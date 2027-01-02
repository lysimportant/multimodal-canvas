use crate::{device, settings::Settings};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::blocking::Client;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;
use std::time::{Duration, Instant};
use url::Url;

type Result<T> = std::result::Result<T, &'static str>;
type Proof = ([u8; 65], [u8; 64]);

#[derive(Deserialize)]
struct Challenge {
    nonce: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    valid: bool,
    server_time: u64,
    expires_at: Value,
    lease_seconds: u64,
}

fn normalized(input: &str) -> Result<String> {
    let code: String = input
        .chars()
        .filter(|c| *c != '-' && !c.is_ascii_whitespace())
        .collect();
    if code.len() != 40 || !code.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("format");
    }
    Ok(code.to_ascii_uppercase())
}

fn post<T: DeserializeOwned>(client: &Client, base: &Url, route: &str, body: &Value) -> Result<T> {
    let url = base.join(route).map_err(|_| "configuration")?;
    let response = client.post(url).json(body).send().map_err(|_| "offline")?;
    match response.status().as_u16() {
        200 => (),
        403 => return Err("unavailable"),
        429 => return Err("limited"),
        _ => return Err("offline"),
    }
    let mut bytes = Vec::new();
    response
        .take(4097)
        .read_to_end(&mut bytes)
        .map_err(|_| "offline")?;
    if bytes.len() > 4096 {
        return Err("offline");
    }
    serde_json::from_slice(&bytes).map_err(|_| "offline")
}

fn lifetime(lease: Lease) -> Result<Duration> {
    if !lease.valid || !(1..=300).contains(&lease.lease_seconds) {
        return Err("unavailable");
    }
    let mut ms = lease.lease_seconds * 1000;
    if !lease.expires_at.is_null() {
        let end = lease.expires_at.as_u64().ok_or("offline")?;
        ms = ms.min(end.saturating_sub(lease.server_time));
    }
    if ms == 0 {
        return Err("unavailable");
    }
    Ok(Duration::from_millis(ms))
}

// Only the fixed service and fixed proof format are available to the bundled activation UI.
fn request(
    base: &Url,
    input: Option<&str>,
    sign: impl FnOnce(&[u8]) -> Result<Proof>,
) -> Result<Instant> {
    let action = if input.is_some() {
        "activate"
    } else {
        "verify"
    };
    let code = input.map(normalized).transpose()?.unwrap_or_default();
    let client = Client::builder();
    #[cfg(test)]
    let client = if base.host_str() == Some("localhost")
        && base.scheme() == "https"
        && std::env::var_os("LOVETV_TEST_PROFILE").is_some()
    {
        let path = std::env::var_os("LOVETV_TEST_CA").ok_or("configuration")?;
        let pem = std::fs::read(path).map_err(|_| "configuration")?;
        let ca = reqwest::Certificate::from_pem(&pem).map_err(|_| "configuration")?;
        client.no_proxy().add_root_certificate(ca)
    } else {
        client
    };
    let client = client
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "offline")?;
    let Challenge { nonce } = post(&client, base, "/v1/challenge", &json!({}))?;
    if nonce.len() != 43
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("offline");
    }
    let message = format!("canvas-desktop-v1\n{action}\n{nonce}\n{code}");
    let (key, signature) = sign(message.as_bytes())?;
    let mut body = json!({"nonce": nonce, "publicKey": STANDARD.encode(key), "signature": STANDARD.encode(signature)});
    if input.is_some() {
        body["code"] = Value::String(code);
    }
    let sent = Instant::now();
    let lease: Lease = post(&client, base, &format!("/v1/{action}"), &body)?;
    let until = sent + lifetime(lease)?;
    if Instant::now() >= until {
        return Err("unavailable");
    }
    Ok(until)
}

pub fn authorize(settings: &Settings, code: Option<&str>) -> Result<Instant> {
    #[cfg(all(test, windows))]
    if std::env::var_os("LOVETV_TEST_PROFILE").is_some() {
        return request(&settings.license, code, |message| {
            device::sign_ephemeral(message).map_err(|_| "device")
        });
    }
    let key = if cfg!(feature = "local-demo") {
        "LoveTV.Canvas.Local.v1"
    } else {
        "LoveTV.Canvas.Device.v1"
    };
    request(&settings.license, code, |message| {
        device::sign(key, message).map_err(|_| "device")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_display_groups_and_rejects_other_input() {
        assert_eq!(normalized(&"abCd1- ".repeat(8)).unwrap(), "ABCD1".repeat(8));
        for bad in ["", "12345", &"G".repeat(40)] {
            assert!(normalized(bad).is_err());
        }
    }

    #[test]
    fn bounds_lease_by_server_clock_and_remaining_validity() {
        let parse = |end, seconds| {
            lifetime(Lease {
                valid: true,
                server_time: 1000,
                expires_at: end,
                lease_seconds: seconds,
            })
        };
        assert_eq!(parse(json!(null), 300), Ok(Duration::from_secs(300)));
        assert_eq!(parse(json!(1008), 300), Ok(Duration::from_millis(8)));
        assert!(parse(json!(1000), 300).is_err());
        assert!(parse(json!("invalid"), 300).is_err());
        assert!(parse(json!(null), 301).is_err());
    }
}
