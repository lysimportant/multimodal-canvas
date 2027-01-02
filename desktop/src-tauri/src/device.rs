//! Windows CNG device identity with a current-user P-256 signing key.

#[cfg(any(windows, test))]
const ECC_PUBLIC_BLOB_LEN: usize = 8 + 64;
#[cfg(any(windows, test))]
const BCRYPT_ECDSA_PUBLIC_P256_MAGIC: u32 = 0x3153_4345;
#[cfg(any(windows, test))]
const NCRYPT_MAX_KEY_NAME_LENGTH: usize = 512;

#[cfg(windows)]
pub use cng::sign;
#[cfg(all(windows, test))]
pub use cng::sign_ephemeral;

#[cfg(not(windows))]
pub fn sign(_key_name: &str, _message: &[u8]) -> Result<([u8; 65], [u8; 64]), String> {
    Err("Windows device identity is unavailable".to_owned())
}

#[cfg(any(windows, test))]
fn key_name_utf16(key_name: &str) -> Result<Vec<u16>, String> {
    let mut name: Vec<_> = key_name
        .encode_utf16()
        .take(NCRYPT_MAX_KEY_NAME_LENGTH + 1)
        .collect();
    if name.is_empty() || name.len() > NCRYPT_MAX_KEY_NAME_LENGTH || name.contains(&0) {
        return Err("invalid Windows device key name".to_owned());
    }
    name.push(0);
    Ok(name)
}

#[cfg(any(windows, test))]
fn public_key_from_ecc_blob(blob: &[u8]) -> Result<[u8; 65], String> {
    if blob.len() != ECC_PUBLIC_BLOB_LEN
        || blob[0..4] != BCRYPT_ECDSA_PUBLIC_P256_MAGIC.to_le_bytes()
        || blob[4..8] != 32u32.to_le_bytes()
    {
        return Err("Windows device public key is not an ECDSA P-256 blob".to_owned());
    }

    // CNG stores the two big-endian coordinates after the little-endian header.
    let mut public_key = [0; 65];
    public_key[0] = 0x04;
    public_key[1..].copy_from_slice(&blob[8..]);
    Ok(public_key)
}

#[cfg(windows)]
mod cng {
    use super::{key_name_utf16, public_key_from_ecc_blob, ECC_PUBLIC_BLOB_LEN};
    use std::ffi::c_void;
    use std::ptr;

    const TPM_PROVIDER: &str = "Microsoft Platform Crypto Provider";
    const SOFTWARE_PROVIDER: &str = "Microsoft Software Key Storage Provider";
    const BCRYPT_SHA256_ALG_HANDLE: *mut c_void = 0x41usize as *mut c_void;
    const NCRYPT_ALLOW_SIGNING_FLAG: u32 = 0x0000_0002;
    const NCRYPT_PERSIST_FLAG: u32 = 0x8000_0000;
    const NCRYPT_SILENT_FLAG: u32 = 0x0000_0040;
    const NTE_BAD_ALGID: u32 = 0x8009_0008;
    const NTE_EXISTS: u32 = 0x8009_000f;
    const NTE_NOT_FOUND: u32 = 0x8009_0011;
    const NTE_BAD_PROVIDER: u32 = 0x8009_0013;
    const NTE_BAD_KEYSET: u32 = 0x8009_0016;
    const NTE_PROV_DLL_NOT_FOUND: u32 = 0x8009_001e;
    const NTE_NOT_SUPPORTED: u32 = 0x8009_0029;
    const NTE_DEVICE_NOT_READY: u32 = 0x8009_0030;
    const NTE_DEVICE_NOT_FOUND: u32 = 0x8009_0035;
    const TBS_E_TPM_NOT_FOUND: u32 = 0x8028_400f;
    const TBS_E_SERVICE_DISABLED: u32 = 0x8028_4010;
    const TPM_E_PCP_DEVICE_NOT_READY: u32 = 0x8029_0401;
    const TPM_E_PCP_NOT_SUPPORTED: u32 = 0x8029_0405;
    const TPM_20_E_ASYMMETRIC: u32 = 0x8028_0081;
    const TPM_20_E_SCHEME: u32 = 0x8028_0092;
    const TPM_20_E_CURVE: u32 = 0x8028_00a6;

    // SECURITY_STATUS and NTSTATUS are 32-bit values. NCRYPT_HANDLE is ULONG_PTR.
    #[link(name = "ncrypt")]
    extern "system" {
        fn NCryptOpenStorageProvider(provider: *mut usize, name: *const u16, flags: u32) -> u32;
        fn NCryptOpenKey(
            provider: usize,
            key: *mut usize,
            name: *const u16,
            legacy_key_spec: u32,
            flags: u32,
        ) -> u32;
        fn NCryptCreatePersistedKey(
            provider: usize,
            key: *mut usize,
            algorithm: *const u16,
            name: *const u16,
            legacy_key_spec: u32,
            flags: u32,
        ) -> u32;
        fn NCryptGetProperty(
            object: usize,
            property: *const u16,
            output: *mut u8,
            output_len: u32,
            written: *mut u32,
            flags: u32,
        ) -> u32;
        fn NCryptSetProperty(
            object: usize,
            property: *const u16,
            input: *const u8,
            input_len: u32,
            flags: u32,
        ) -> u32;
        fn NCryptFinalizeKey(key: usize, flags: u32) -> u32;
        fn NCryptExportKey(
            key: usize,
            export_key: usize,
            blob_type: *const u16,
            parameters: *mut c_void,
            output: *mut u8,
            output_len: u32,
            written: *mut u32,
            flags: u32,
        ) -> u32;
        fn NCryptSignHash(
            key: usize,
            padding: *mut c_void,
            hash: *const u8,
            hash_len: u32,
            signature: *mut u8,
            signature_len: u32,
            written: *mut u32,
            flags: u32,
        ) -> u32;
        #[cfg(test)]
        fn NCryptVerifySignature(
            key: usize,
            padding: *mut c_void,
            hash: *const u8,
            hash_len: u32,
            signature: *const u8,
            signature_len: u32,
            flags: u32,
        ) -> u32;
        fn NCryptFreeObject(object: usize) -> u32;
    }

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptHash(
            algorithm: *mut c_void,
            secret: *const u8,
            secret_len: u32,
            input: *const u8,
            input_len: u32,
            output: *mut u8,
            output_len: u32,
        ) -> i32;
    }

    struct Handle(usize);

    impl Drop for Handle {
        fn drop(&mut self) {
            // This guard is constructed only for handles returned successfully by CNG.
            unsafe {
                let _ = NCryptFreeObject(self.0);
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain([0]).collect()
    }

    fn check(status: u32) -> Result<(), u32> {
        if status == 0 {
            Ok(())
        } else {
            Err(status)
        }
    }

    fn error(operation: &str, status: u32) -> String {
        format!("Windows device identity {operation} failed (0x{status:08X})")
    }

    fn tpm_unavailable(status: u32) -> bool {
        matches!(
            status,
            NTE_BAD_PROVIDER
                | NTE_PROV_DLL_NOT_FOUND
                | NTE_DEVICE_NOT_READY
                | NTE_DEVICE_NOT_FOUND
                | TBS_E_TPM_NOT_FOUND
                | TBS_E_SERVICE_DISABLED
                | TPM_E_PCP_DEVICE_NOT_READY
        )
    }

    fn tpm_key_unsupported(status: u32) -> bool {
        matches!(
            status,
            NTE_BAD_ALGID
                | NTE_NOT_SUPPORTED
                | TPM_E_PCP_NOT_SUPPORTED
                | TPM_20_E_ASYMMETRIC
                | TPM_20_E_SCHEME
                | TPM_20_E_CURVE
        )
    }

    fn open_provider(name: &str) -> Result<Handle, u32> {
        let name = wide(name);
        let mut provider = 0;
        check(unsafe { NCryptOpenStorageProvider(&mut provider, name.as_ptr(), 0) })?;
        Ok(Handle(provider))
    }

    fn open_key(provider: &Handle, name: &[u16]) -> Result<Option<Handle>, u32> {
        let mut key = 0;
        let status =
            unsafe { NCryptOpenKey(provider.0, &mut key, name.as_ptr(), 0, NCRYPT_SILENT_FLAG) };
        match status {
            0 => Ok(Some(Handle(key))),
            NTE_BAD_KEYSET | NTE_NOT_FOUND => Ok(None),
            status => Err(status),
        }
    }

    fn set_property(key: &Handle, property: &str, value: u32, flags: u32) -> Result<(), u32> {
        let property = wide(property);
        check(unsafe {
            NCryptSetProperty(
                key.0,
                property.as_ptr(),
                (&value as *const u32).cast(),
                4,
                flags,
            )
        })
    }

    fn create_key(provider: &Handle, name: Option<&[u16]>) -> Result<Handle, u32> {
        let algorithm = wide("ECDSA_P256");
        let (key_name, property_flags) = match name {
            Some(name) => (name.as_ptr(), NCRYPT_PERSIST_FLAG),
            None => (ptr::null(), 0),
        };
        let mut key = 0;
        // A non-null name and zero flags create a current-user persistent key.
        // Omitting OVERWRITE protects an existing key during concurrent creation.
        check(unsafe {
            NCryptCreatePersistedKey(provider.0, &mut key, algorithm.as_ptr(), key_name, 0, 0)
        })?;
        let key = Handle(key);
        set_property(&key, "Export Policy", 0, property_flags)?;
        set_property(&key, "Key Usage", NCRYPT_ALLOW_SIGNING_FLAG, property_flags)?;
        check(unsafe { NCryptFinalizeKey(key.0, 0) })?;
        Ok(key)
    }

    fn create_or_open_key(provider: &Handle, name: &[u16]) -> Result<Handle, u32> {
        match create_key(provider, Some(name)) {
            Err(NTE_EXISTS) => open_key(provider, name).ok().flatten().ok_or(NTE_EXISTS),
            result => result,
        }
    }

    fn check_export_policy(key: &Handle) -> Result<(), String> {
        let property = wide("Export Policy");
        let mut policy = 0u32;
        let mut written = 0;
        check(unsafe {
            NCryptGetProperty(
                key.0,
                property.as_ptr(),
                (&mut policy as *mut u32).cast(),
                4,
                &mut written,
                NCRYPT_SILENT_FLAG,
            )
        })
        .map_err(|status| error("reading key export policy", status))?;
        if written != 4 || policy != 0 {
            return Err("Windows device key does not have a non-exportable policy".to_owned());
        }
        Ok(())
    }

    fn sha256(message: &[u8]) -> Result<[u8; 32], String> {
        let input_len = u32::try_from(message.len()).map_err(|_| {
            "Windows device signing message exceeds the CNG length limit".to_owned()
        })?;
        let mut digest = [0; 32];
        // The system pseudo-handle is borrowed and does not require closure.
        let status = unsafe {
            BCryptHash(
                BCRYPT_SHA256_ALG_HANDLE,
                ptr::null(),
                0,
                message.as_ptr(),
                input_len,
                digest.as_mut_ptr(),
                digest.len() as u32,
            )
        };
        check(status as u32).map_err(|status| error("hashing the message", status))?;
        Ok(digest)
    }

    fn sign_using_key(key: &Handle, digest: &[u8; 32]) -> Result<([u8; 65], [u8; 64]), String> {
        check_export_policy(key)?;
        let blob_type = wide("ECCPUBLICBLOB");
        let mut blob = [0; ECC_PUBLIC_BLOB_LEN];
        let mut blob_len = 0;
        check(unsafe {
            NCryptExportKey(
                key.0,
                0,
                blob_type.as_ptr(),
                ptr::null_mut(),
                blob.as_mut_ptr(),
                blob.len() as u32,
                &mut blob_len,
                NCRYPT_SILENT_FLAG,
            )
        })
        .map_err(|status| error("exporting the public key", status))?;
        let blob = blob
            .get(..blob_len as usize)
            .ok_or_else(|| "Windows device public key has an unexpected length".to_owned())?;
        let public_key = public_key_from_ecc_blob(blob)?;

        // ECDSA signatures are fixed-width, big-endian r || s (IEEE P1363).
        let mut signature = [0; 64];
        let mut signature_len = 0;
        check(unsafe {
            NCryptSignHash(
                key.0,
                ptr::null_mut(),
                digest.as_ptr(),
                digest.len() as u32,
                signature.as_mut_ptr(),
                signature.len() as u32,
                &mut signature_len,
                NCRYPT_SILENT_FLAG,
            )
        })
        .map_err(|status| error("signing the message", status))?;
        if signature_len != signature.len() as u32 {
            return Err("Windows device signature has an unexpected length".to_owned());
        }
        Ok((public_key, signature))
    }

    pub fn sign(key_name: &str, message: &[u8]) -> Result<([u8; 65], [u8; 64]), String> {
        let name = key_name_utf16(key_name)?;
        let digest = sha256(message)?;

        let tpm = match open_provider(TPM_PROVIDER) {
            Ok(provider) => match open_key(&provider, &name) {
                Ok(Some(key)) => return sign_using_key(&key, &digest),
                Ok(None) => Some(provider),
                Err(status) if tpm_unavailable(status) => None,
                Err(status) => return Err(error("opening the TPM key", status)),
            },
            Err(status)
                if tpm_unavailable(status)
                    || matches!(
                        status,
                        NTE_NOT_FOUND | NTE_NOT_SUPPORTED | TPM_E_PCP_NOT_SUPPORTED
                    ) =>
            {
                None
            }
            Err(status) => return Err(error("opening the TPM provider", status)),
        };

        // A software key created during fallback remains the device identity
        // when the TPM becomes available later.
        let software = open_provider(SOFTWARE_PROVIDER)
            .map_err(|status| error("opening the software provider", status))?;
        if let Some(key) = open_key(&software, &name)
            .map_err(|status| error("opening the software key", status))?
        {
            return sign_using_key(&key, &digest);
        }

        if let Some(provider) = tpm {
            match create_or_open_key(&provider, &name) {
                Ok(key) => return sign_using_key(&key, &digest),
                Err(status) if tpm_unavailable(status) || tpm_key_unsupported(status) => {}
                Err(status) => return Err(error("creating the TPM key", status)),
            }
        }
        let key = create_or_open_key(&software, &name)
            .map_err(|status| error("creating the software key", status))?;
        sign_using_key(&key, &digest)
    }

    #[cfg(test)]
    pub fn sign_ephemeral(message: &[u8]) -> Result<([u8; 65], [u8; 64]), String> {
        // The smoke test never opens or creates a named key in the user profile.
        static KEY: std::sync::OnceLock<Handle> = std::sync::OnceLock::new();
        let key = KEY.get_or_init(|| {
            let provider = open_provider(SOFTWARE_PROVIDER).unwrap();
            create_key(&provider, None).unwrap()
        });
        sign_using_key(key, &sha256(message)?)
    }

    #[cfg(test)]
    #[test]
    fn signs_and_verifies_with_an_ephemeral_windows_key() {
        let provider = open_provider(SOFTWARE_PROVIDER).unwrap();
        let key = create_key(&provider, None).unwrap();
        let digest = sha256(b"abc").unwrap();
        assert_eq!(
            digest,
            [
                0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
                0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
                0xf2, 0x00, 0x15, 0xad,
            ]
        );
        let (public_key, signature) = sign_using_key(&key, &digest).unwrap();
        assert_eq!(public_key[0], 4);
        assert_eq!(
            unsafe {
                NCryptVerifySignature(
                    key.0,
                    ptr::null_mut(),
                    digest.as_ptr(),
                    digest.len() as u32,
                    signature.as_ptr(),
                    signature.len() as u32,
                    0,
                )
            },
            0
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{key_name_utf16, public_key_from_ecc_blob, ECC_PUBLIC_BLOB_LEN};

    #[test]
    fn converts_only_p256_ecdsa_public_blobs() {
        let mut blob = [0; ECC_PUBLIC_BLOB_LEN];
        blob[..8].copy_from_slice(b"ECS1\x20\x00\x00\x00");
        blob[8..40].fill(1);
        blob[40..].fill(2);

        let point = public_key_from_ecc_blob(&blob).unwrap();
        assert_eq!(point[0], 4);
        assert_eq!(point[1..33], [1; 32]);
        assert_eq!(point[33..], [2; 32]);

        assert!(public_key_from_ecc_blob(&blob[..71]).is_err());
        blob[4] = 31;
        assert!(public_key_from_ecc_blob(&blob).is_err());
        blob[4] = 32;
        blob[3] = b'2';
        assert!(public_key_from_ecc_blob(&blob).is_err());
    }

    #[test]
    fn validates_and_terminates_windows_key_names() {
        assert!(key_name_utf16("").is_err());
        assert!(key_name_utf16("bad\0name").is_err());
        assert_eq!(key_name_utf16("设备").unwrap(), [0x8bbe, 0x5907, 0]);
        assert_eq!(key_name_utf16(&"🖥".repeat(256)).unwrap().len(), 513);
        assert!(key_name_utf16(&"🖥".repeat(257)).is_err());
    }
}
