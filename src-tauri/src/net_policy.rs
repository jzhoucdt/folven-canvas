use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

pub(crate) fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        || octets[0] == 0
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 198 && (octets[1] & 0xfe) == 18)
        || octets[0] >= 240
}

pub(crate) fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_non_public_ipv4(mapped);
    }
    let seg = ip.segments();
    let nat64 = seg[..6] == [0x0064, 0xff9b, 0, 0, 0, 0] || seg[..3] == [0x0064, 0xff9b, 1];
    let six_to_four = seg[0] == 0x2002;
    let teredo = seg[..2] == [0x2001, 0];
    let documentation = seg[..2] == [0x2001, 0x0db8] || (seg[0] == 0x3fff && seg[1] < 0x1000);
    let benchmarking = seg[..3] == [0x2001, 0x0002, 0];
    let link_local = (seg[0] & 0xffc0) == 0xfe80;
    let unique_local = (seg[0] & 0xfe00) == 0xfc00;
    let site_local = (seg[0] & 0xffc0) == 0xfec0;
    let discard = seg[..4] == [0x0100, 0, 0, 0];
    let ipv4_compatible = seg[..6] == [0, 0, 0, 0, 0, 0];
    let non_global_unicast = (seg[0] & 0xe000) != 0x2000;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || nat64
        || six_to_four
        || teredo
        || documentation
        || benchmarking
        || link_local
        || unique_local
        || site_local
        || discard
        || ipv4_compatible
        || non_global_unicast
}

pub(crate) fn is_non_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_non_public_ipv4(v4),
        IpAddr::V6(v6) => is_non_public_ipv6(v6),
    }
}

pub(crate) fn is_blocked_hostname(host: &str) -> bool {
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return true;
    }
    matches!(
        normalized.as_str(),
        "localhost"
            | "local"
            | "internal"
            | "home.arpa"
            | "metadata.google.internal"
            | "metadata.goog"
            | "metadata.azure.internal"
            | "instance-data"
    ) || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".internal")
        || normalized.ends_with(".home.arpa")
}

pub(crate) fn has_userinfo(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some()
}

pub(crate) fn has_control_or_whitespace(raw: &str) -> bool {
    raw.chars()
        .any(|character| character.is_control() || character.is_whitespace())
}

#[cfg(any(desktop, test))]
pub(crate) fn has_control_or_backslash(raw: &str) -> bool {
    raw.contains('\\') || raw.chars().any(char::is_control)
}

#[cfg(any(desktop, test))]
pub(crate) fn is_public_http_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "https" | "http") || has_userinfo(url) {
        return false;
    }
    match url.host() {
        Some(Host::Domain(host)) => {
            let normalized = host.trim_end_matches('.');
            normalized.contains('.') && !is_blocked_hostname(normalized)
        }
        Some(Host::Ipv4(ip)) => !is_non_public_ipv4(ip),
        Some(Host::Ipv6(ip)) => !is_non_public_ipv6(ip),
        None => false,
    }
}

pub(crate) fn parse_strict_https_url(raw: &str) -> Option<Url> {
    let raw = raw.trim();
    let valid_prefix = raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    if !valid_prefix
        || raw[8..].starts_with(['/', '?', '#'])
        || has_control_or_whitespace(raw)
        || raw.contains('\\')
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if has_userinfo(&url) {
        return None;
    }
    match url.host()? {
        Host::Domain(host) => (!is_blocked_hostname(host)).then_some(url),
        Host::Ipv4(ip) => (!is_non_public_ipv4(ip)).then_some(url),
        Host::Ipv6(ip) => (!is_non_public_ipv6(ip)).then_some(url),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_public_ipv4_addresses() {
        for address in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.254",
            "192.0.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.254",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            let ip: Ipv4Addr = address.parse().unwrap();
            assert!(
                is_non_public_ipv4(ip),
                "expected {address} to be non-public"
            );
            assert!(
                is_non_public_ip(IpAddr::V4(ip)),
                "expected {address} to be non-public"
            );
        }

        for address in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1"] {
            let ip: Ipv4Addr = address.parse().unwrap();
            assert!(!is_non_public_ipv4(ip), "expected {address} to be public");
        }
    }

    #[test]
    fn rejects_non_public_ipv6_ranges_including_tunnel_and_benchmarking() {
        for address in [
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a00:1",
            "64:ff9b:1:ffff::1",
            "100::1",
            "2001:0:ffff::1",
            "2001:2::1",
            "2001:db8::1",
            "3fff:fff::1",
            "2002:c0a8:101::1",
            "fc00::1",
            "fd00:ec2::254",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "4000::1",
        ] {
            let ip: Ipv6Addr = address.parse().unwrap();
            assert!(
                is_non_public_ipv6(ip),
                "expected {address} to be non-public"
            );
            assert!(
                is_non_public_ip(IpAddr::V6(ip)),
                "expected {address} to be non-public"
            );
        }

        for address in [
            "2606:4700:4700::1111",
            "2606:2800:220:1:248:1893:25c8:1946",
            "::ffff:93.184.216.34",
        ] {
            let ip: Ipv6Addr = address.parse().unwrap();
            assert!(!is_non_public_ipv6(ip), "expected {address} to be public");
        }
    }

    #[test]
    fn rejects_blocked_hostnames_and_suffixes() {
        for host in [
            "",
            ".",
            "localhost",
            "LOCALHOST.",
            "sub.localhost",
            "tauri.localhost.",
            "printer.local",
            "PRINTER.LOCAL.",
            "service.internal",
            "api.internal.",
            "local.",
            "internal",
            "home.arpa",
            "router.home.arpa",
            "NAS.HOME.ARPA.",
            "metadata.google.internal",
            "metadata.goog",
            "metadata.azure.internal",
            "instance-data",
        ] {
            assert!(
                is_blocked_hostname(host),
                "expected hostname {host:?} to be blocked"
            );
        }

        for host in [
            "example.com",
            "github.com",
            "dl.folven.cn",
            "www.bilibili.com",
        ] {
            assert!(
                !is_blocked_hostname(host),
                "expected hostname {host:?} to be allowed"
            );
        }
    }

    #[test]
    fn validates_public_http_and_strict_https_urls() {
        assert!(is_public_http_url(
            &Url::parse("https://example.org/").unwrap()
        ));
        assert!(is_public_http_url(
            &Url::parse("http://[2606:4700:4700::1111]/").unwrap()
        ));
        for blocked in [
            "https://[2002:c0a8:101::1]/",
            "https://[2001:0:ffff::1]/",
            "https://[2001:2::1]/",
            "https://[64:ff9b::a00:1]/",
            "https://service.local/",
            "https://service.internal/",
            "https://router.home.arpa/",
            "https://intranet/",
            "https://user:pass@example.org/",
            "ftp://example.org/",
        ] {
            assert!(
                !is_public_http_url(&Url::parse(blocked).unwrap()),
                "expected {blocked} to be rejected"
            );
        }

        let parsed = parse_strict_https_url("  HTTPS://example.com/latest.json  ").unwrap();
        assert_eq!(parsed.as_str(), "https://example.com/latest.json");
        for invalid in [
            "",
            "http://example.com/latest.json",
            "https:///example.com/latest.json",
            "https://user:pass@example.com/latest.json",
            "https://example.com/a b",
            r"https://example.com\a",
            "https://127.0.0.1/latest.json",
            "https://localhost/latest.json",
            "https://api.internal/latest.json",
            "https://[2002:c0a8:101::1]/latest.json",
        ] {
            assert!(
                parse_strict_https_url(invalid).is_none(),
                "expected {invalid:?} to be rejected"
            );
        }
    }
}
