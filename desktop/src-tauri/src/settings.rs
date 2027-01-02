use url::Url;

pub struct Settings {
    pub web: Url,
    pub license: Url,
    trusted: Vec<Url>,
}

fn endpoint(raw: &str, local: bool) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|_| "configuration")?;
    let secure = url.scheme() == "https" && url.host_str().is_some();
    let reserved = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.');
            host == "localhost" || host.ends_with(".localhost")
        }
        None => true,
    };
    let loopback =
        url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
    if !(secure || (local && loopback))
        || (!local && reserved)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url
            .host_str()
            .is_some_and(|host| host.contains('*') || host == "tauri.localhost")
    {
        return Err("configuration");
    }
    Ok(url)
}

impl Settings {
    pub fn load() -> Result<Self, &'static str> {
        #[cfg(test)]
        if std::env::var_os("LOVETV_TEST_PROFILE").is_some() {
            return Self::parse(
                &std::env::var("LOVETV_TEST_APP").unwrap(),
                &std::env::var("LOVETV_TEST_LICENSE").unwrap(),
                &std::env::var("LOVETV_TEST_NAVIGATION").unwrap_or_default(),
                true,
            );
        }
        let local = cfg!(feature = "local-demo");
        let web = option_env!("LOVETV_WEB_ORIGIN").unwrap_or(if local {
            "http://localhost:8080"
        } else {
            ""
        });
        let license = option_env!("LOVETV_LICENSE_ORIGIN").unwrap_or(if local {
            "http://127.0.0.1:8787"
        } else {
            ""
        });
        Self::parse(
            web,
            license,
            option_env!("LOVETV_NAVIGATION_ORIGINS").unwrap_or(""),
            local,
        )
    }

    fn parse(web: &str, license: &str, extra: &str, local: bool) -> Result<Self, &'static str> {
        let web = endpoint(web, local)?;
        let license = endpoint(license, local)?;
        let mut trusted = vec![web.clone()];
        for origin in extra.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            trusted.push(endpoint(origin, local)?);
        }
        if trusted
            .iter()
            .any(|entry| entry.origin() == license.origin())
        {
            return Err("configuration");
        }
        Ok(Self {
            web,
            license,
            trusted,
        })
    }

    pub fn permits(&self, url: &Url) -> bool {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && self
                .trusted
                .iter()
                .any(|entry| entry.origin() == url.origin())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_configured_navigation_origins_are_accepted() {
        let settings = Settings::parse(
            "https://app.example",
            "https://license.example",
            "https://login.example, https://pay.example:9443",
            false,
        )
        .unwrap();
        for origin in [
            "https://app.example/a",
            "https://pay.example:9443/",
            "https://login.example/?a=1",
        ] {
            assert!(settings.permits(&Url::parse(origin).unwrap()));
        }
        for origin in [
            "https://app.example.invalid",
            "https://pay.example/",
            "http://login.example",
            "file:///C:/",
            "https://license.example",
            "https://x@app.example/",
            "blob:https://app.example/file",
        ] {
            assert!(!settings.permits(&Url::parse(origin).unwrap()));
        }
    }
    #[test]
    fn production_requires_bare_https_origins() {
        for bad in [
            "http://localhost:8787",
            "http://example.org",
            "https://example.org/x",
            "https://example.org/?k=0",
            "https://tauri.localhost",
            "https://*.example",
            "https://127.0.0.2",
            "https://test.localhost",
            "",
        ] {
            assert!(endpoint(bad, false).is_err());
        }
        assert!(endpoint("http://localhost:8787", true).is_ok());
        assert!(endpoint("http://example.org:8787", true).is_err());
        for (web, extra) in [
            ("https://license.example", ""),
            ("https://app.example", "https://license.example/"),
        ] {
            assert!(Settings::parse(web, "https://license.example", extra, false).is_err());
        }
    }
}
