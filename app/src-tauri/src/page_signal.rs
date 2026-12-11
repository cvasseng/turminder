//! The page's mic button (§28.6, §33.6).
//!
//! The service's page has no channel to native code and is given none: the
//! `shell-chrome` capability names no remote URL and no command is exposed to
//! it. What a page *can* always do is ask its own window to navigate, so that
//! is the one signal — the main window asked to go to
//! `turminder-shell://voice?k=<token>` is refused (the page stays where it is)
//! and counts as one press of *Talk to <name>*.
//!
//! The origin test alone cannot hold that line. The navigation hook is told a
//! URL, never which frame asked, so a model-authored embed navigating its own
//! frame — or a link that redirects — arrives looking exactly like the page
//! while the window still shows the service. Hence the token: a fresh one per
//! load of the service's page, handed only to that page (`"here"`), which an
//! embed's opaque origin cannot read. It is the shell's value, not the page's,
//! so there is still nothing in the URL for a page to choose.
//!
//! "The service's page" is the chat page itself, `/` or `/index.html`: the
//! service also serves model-authored documents from its own origin (a
//! freestanding embed, a print page), sandboxed by a response header that the
//! shell's call into a page does not respect. None of them is told anything,
//! and no signal counts while one is showing.
//!
//! The decision is a pure function so that the boundary it draws (§14.3) is
//! tested rather than eyeballed.

use url::Url;

/// The scheme the shell owns. Nothing serves it, so a navigation to it that
/// was allowed through would only be an error page in place of the chat.
pub const SCHEME: &str = "turminder-shell";

/// Everything in a signal before the token, byte for byte.
const SIGNAL_PREFIX: &str = "turminder-shell://voice?k=";

/// 128 bits, as lowercase hex: the only form a token ever takes, so the only
/// form a signal is accepted in.
const TOKEN_BYTES: usize = 16;
const TOKEN_HEX_LEN: usize = TOKEN_BYTES * 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Not the shell's scheme: the navigation goes ahead exactly as it would
    /// have without this module — the connect flow, the QR fragment, the
    /// shell's own `location.replace` calls, ordinary links.
    Allow,
    /// The shell's scheme, but not a signal it honours: refused, and nothing
    /// else happens.
    Ignore,
    /// The mic button, from the page of the service the shell is connected to,
    /// with the token that page was given: refused, and treated as one press
    /// of *Talk to <name>*.
    Honour,
}

/// What a navigation of the main window is.
///
/// `target` is where the page asked to go, `current` the URL the main window is
/// showing, `service` the base URL of the service the shell is connected to
/// (`None` with no connection), `token` the token handed to the current load
/// (`None` before any load was announced). Whether a navigation is allowed at
/// all depends on `target` alone, which is what lets the navigation hook answer
/// on the thread it arrives on without reading the connection there.
pub fn decide(
    target: &Url,
    current: Option<&Url>,
    service: Option<&Url>,
    token: Option<&str>,
) -> Decision {
    if target.scheme() != SCHEME {
        return Decision::Allow;
    }
    if !token_matches(target, token) {
        return Decision::Ignore;
    }
    match current {
        Some(current) if is_chat_page(current, service) => Decision::Honour,
        _ => Decision::Ignore,
    }
}

/// The token a signal presents, if `target` has exactly the signal's shape:
/// `turminder-shell://voice?k=` and 32 lowercase hex digits, nothing before,
/// between or after — no path, port, userinfo, fragment, second pair or
/// percent-encoding. Anything else is not a signal, and gets no worker.
pub fn presented_token(target: &Url) -> Option<&str> {
    let token = target.as_str().strip_prefix(SIGNAL_PREFIX)?;
    let well_formed = token.len() == TOKEN_HEX_LEN
        && token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    well_formed.then_some(token)
}

/// Does `target` present the current token? No token yet is no match.
///
/// Compared without an early exit: every byte is looked at whatever the first
/// difference, so the time taken says nothing about how much of a guess was
/// right. The length is public (it is fixed) and is checked first.
pub fn token_matches(target: &Url, current: Option<&str>) -> bool {
    let (Some(presented), Some(current)) = (presented_token(target), current) else {
        return false;
    };
    if presented.len() != current.len() {
        return false;
    }
    presented
        .bytes()
        .zip(current.bytes())
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

/// A fresh token from `fill`, which must be a cryptographically secure source
/// and reports whether it could fill the buffer. `None` when it could not: a
/// load with no token is a page whose button does nothing, which is the safe
/// way to fail.
pub fn mint(fill: impl FnOnce(&mut [u8]) -> bool) -> Option<String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    if !fill(&mut bytes) {
        return None;
    }
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The call that tells the service's page where it is, with its token as a
/// JSON string literal — the token is the shell's own hex, but nothing is put
/// into a script unquoted.
pub fn here_script(token: &str) -> String {
    format!(
        "window.turminderShellVoice?.(\"here\", {})",
        serde_json::Value::String(token.to_string())
    )
}

/// Is `page` the chat page of the service the shell is connected to — its
/// origin, at `/` or `/index.html` (§28.6 *Only the chat page*)?
///
/// The other half of the conversation: only that page is told it is in the
/// shell (`"here"`), and only while the window shows it is a signal honoured.
/// No connection, the shell's own pages, every other origin and every other
/// document the service serves are not. The path is compared as the parser
/// leaves it: dot segments are already resolved there, exactly as the webview
/// resolved them before it asked the server, so `/a/../index.html` *is* the
/// chat page; percent-encoding and case are not undone, and a spelling the
/// server would route elsewhere is not it.
pub fn is_chat_page(page: &Url, service: Option<&Url>) -> bool {
    service.is_some_and(|service| same_origin(page, service))
        && matches!(page.path(), "/" | "/index.html")
}

/// Scheme, host and port, with the scheme's default port filled in — the web's
/// own notion of origin. A scheme with no defined origin (the shell's local
/// pages on some platforms, `data:`, `about:`) gets an opaque origin, and an
/// opaque origin equals nothing, not even another taken from the same URL.
fn same_origin(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    const SERVICE: &str = "http://192.0.2.5:7787";
    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    const PREVIOUS: &str = "fedcba9876543210fedcba9876543210";

    fn signal(token: &str) -> Url {
        url(&format!("{SIGNAL_PREFIX}{token}"))
    }

    fn from(current: &str) -> Decision {
        decide(
            &signal(TOKEN),
            Some(&url(current)),
            Some(&url(SERVICE)),
            Some(TOKEN),
        )
    }

    fn with(target: &str) -> Decision {
        decide(
            &url(target),
            Some(&url("http://192.0.2.5:7787/")),
            Some(&url(SERVICE)),
            Some(TOKEN),
        )
    }

    #[test]
    fn the_connected_services_page_with_its_token_is_honoured() {
        assert_eq!(from("http://192.0.2.5:7787/"), Decision::Honour);
        // Path, query and fragment are not part of the origin: the chat page
        // keeps its state in all three.
        assert_eq!(
            from("http://192.0.2.5:7787/index.html?x=1#conversation"),
            Decision::Honour
        );
    }

    #[test]
    fn a_service_document_that_is_not_the_chat_page_is_ignored() {
        // The right origin and the right token, from a model-authored document
        // the service serves beside the chat page.
        for current in [
            "http://192.0.2.5:7787/embed/x",
            "http://192.0.2.5:7787/embed/",
            "http://192.0.2.5:7787/print/abc",
            "http://192.0.2.5:7787/setup.html",
            "http://192.0.2.5:7787/some/where?x=1#conversation",
        ] {
            assert_eq!(from(current), Decision::Ignore, "{current}");
        }
    }

    #[test]
    fn a_token_that_is_not_the_current_one_is_ignored() {
        // Wrong, and the previous load's.
        assert_eq!(
            with(&format!("{SIGNAL_PREFIX}{}", "0".repeat(32))),
            Decision::Ignore
        );
        assert_eq!(
            with(&format!("{SIGNAL_PREFIX}{PREVIOUS}")),
            Decision::Ignore
        );
        // One digit off, at the end, where an early exit would be slowest.
        assert_eq!(
            with(&format!("{SIGNAL_PREFIX}0123456789abcdef0123456789abcdee")),
            Decision::Ignore
        );
    }

    #[test]
    fn no_token_announced_yet_is_ignored() {
        let page = url("http://192.0.2.5:7787/");
        assert_eq!(
            decide(&signal(TOKEN), Some(&page), Some(&url(SERVICE)), None),
            Decision::Ignore
        );
    }

    #[test]
    fn a_signal_without_a_usable_token_is_ignored() {
        for target in [
            // The bare signal of the first design is no longer one.
            "turminder-shell://voice",
            "turminder-shell://voice?k=",
            "turminder-shell://voice?",
            "turminder-shell://voice?key=0123456789abcdef0123456789abcdef",
            // Extra pairs, either side, and a second `k`.
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdef&x=1",
            "turminder-shell://voice?x=1&k=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdef&k=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice?k=fedcba9876543210fedcba9876543210&k=0123456789abcdef0123456789abcdef",
            // In the fragment rather than the query, or with a fragment after.
            "turminder-shell://voice#k=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdef#",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdef#x",
            // Percent-encoded: the same bytes after decoding, not the same URL.
            "turminder-shell://voice?k=%30123456789abcdef0123456789abcdef",
            "turminder-shell://voice?%6B=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcde%66",
            // Case, length and alphabet.
            "turminder-shell://voice?k=0123456789ABCDEF0123456789ABCDEF",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdef0",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcde",
            "turminder-shell://voice?k=0123456789abcdef0123456789abcdeg",
            // The right token on the wrong shape.
            "turminder-shell://voice/?k=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice/x?k=0123456789abcdef0123456789abcdef",
            "turminder-shell://voice:1?k=0123456789abcdef0123456789abcdef",
            "turminder-shell://user@voice?k=0123456789abcdef0123456789abcdef",
            "turminder-shell://Voice?k=0123456789abcdef0123456789abcdef",
            "turminder-shell://speak?k=0123456789abcdef0123456789abcdef",
            "turminder-shell:voice?k=0123456789abcdef0123456789abcdef",
            "turminder-shell:",
        ] {
            assert_eq!(with(target), Decision::Ignore, "{target}");
        }
        // The parser lowercases a scheme, and so does every browser: this is
        // the same URL, not a look-alike.
        assert_eq!(
            with("TURMINDER-SHELL://voice?k=0123456789abcdef0123456789abcdef"),
            Decision::Honour
        );
    }

    #[test]
    fn only_the_exact_shape_presents_a_token() {
        assert_eq!(presented_token(&signal(TOKEN)), Some(TOKEN));
        assert_eq!(presented_token(&url("turminder-shell://voice")), None);
        assert_eq!(
            presented_token(&url(
                "turminder-shell://voice?k=0123456789abcdef0123456789abcdef&k=1"
            )),
            None
        );
        assert!(token_matches(&signal(TOKEN), Some(TOKEN)));
        assert!(!token_matches(&signal(TOKEN), Some(PREVIOUS)));
        assert!(!token_matches(&signal(TOKEN), Some("")));
        assert!(!token_matches(&signal(TOKEN), None));
    }

    #[test]
    fn https_services_compare_with_their_default_port() {
        let service = url("https://assistant.example.test");
        let current = url("https://assistant.example.test:443/");
        assert_eq!(
            decide(&signal(TOKEN), Some(&current), Some(&service), Some(TOKEN)),
            Decision::Honour
        );
    }

    #[test]
    fn the_bundled_sidecar_is_honoured_on_its_own_port() {
        let service = url("http://127.0.0.1:41234");
        let target = signal(TOKEN);
        assert_eq!(
            decide(
                &target,
                Some(&url("http://127.0.0.1:41234/")),
                Some(&service),
                Some(TOKEN)
            ),
            Decision::Honour
        );
        // A name for the same address is a different origin, as in a browser.
        assert_eq!(
            decide(
                &target,
                Some(&url("http://localhost:41234/")),
                Some(&service),
                Some(TOKEN)
            ),
            Decision::Ignore
        );
    }

    #[test]
    fn a_look_alike_origin_is_ignored_even_with_the_token() {
        // Another port on the same host.
        assert_eq!(from("http://192.0.2.5:7788/"), Decision::Ignore);
        assert_eq!(from("http://192.0.2.5/"), Decision::Ignore);
        // The same host and port over the other scheme.
        assert_eq!(from("https://192.0.2.5:7787/"), Decision::Ignore);
        // A host that only starts with the service's.
        assert_eq!(from("http://192.0.2.50:7787/"), Decision::Ignore);
        assert_eq!(
            from("http://192.0.2.5.attacker.test:7787/"),
            Decision::Ignore
        );
        // Userinfo that spells the service, in front of someone else's host.
        assert_eq!(
            from("http://192.0.2.5:7787@attacker.test/"),
            Decision::Ignore
        );
        assert_eq!(
            from("http://192.0.2.5:7787@attacker.test:7787/"),
            Decision::Ignore
        );
        // Somewhere else entirely.
        assert_eq!(from("https://attacker.test/"), Decision::Ignore);
    }

    #[test]
    fn named_hosts_do_not_match_by_prefix_or_suffix() {
        let service = url("https://assistant.example.test");
        for current in [
            "https://assistant.example.test.attacker.test/",
            "https://evil-assistant.example.test/",
            "https://sub.assistant.example.test/",
            "https://assistant.example.test@attacker.test/",
            "http://assistant.example.test/",
            "https://assistant.example.test:8443/",
        ] {
            assert_eq!(
                decide(
                    &signal(TOKEN),
                    Some(&url(current)),
                    Some(&service),
                    Some(TOKEN)
                ),
                Decision::Ignore,
                "{current}"
            );
        }
    }

    #[test]
    fn the_shells_own_pages_are_ignored() {
        // Tauri 2 serves the local pages from `tauri://localhost` on Linux and
        // macOS, and from `http://tauri.localhost` on Windows and Android;
        // neither is the service.
        assert_eq!(from("tauri://localhost/"), Decision::Ignore);
        assert_eq!(from("http://tauri.localhost/"), Decision::Ignore);
        assert_eq!(
            from("http://tauri.localhost/index.html#connect"),
            Decision::Ignore
        );
        assert_eq!(from("about:blank"), Decision::Ignore);
        assert_eq!(from("data:text/html,hello"), Decision::Ignore);
    }

    #[test]
    fn opaque_origins_never_match_each_other() {
        // Were the service ever recorded under a scheme with no origin, the
        // page could not be on it in any sense that matters.
        let odd = url("tauri://localhost/");
        assert_eq!(
            decide(&signal(TOKEN), Some(&odd), Some(&odd), Some(TOKEN)),
            Decision::Ignore
        );
    }

    #[test]
    fn no_connection_or_no_page_is_ignored() {
        let target = signal(TOKEN);
        let page = url("http://192.0.2.5:7787/");
        let service = url(SERVICE);
        assert_eq!(
            decide(&target, Some(&page), None, Some(TOKEN)),
            Decision::Ignore
        );
        assert_eq!(
            decide(&target, None, Some(&service), Some(TOKEN)),
            Decision::Ignore
        );
        assert_eq!(decide(&target, None, None, None), Decision::Ignore);
    }

    #[test]
    fn every_other_scheme_is_left_alone() {
        // Whatever the page, the connection and the token, a navigation that
        // is not the shell's goes ahead — the connect flow, the QR fragment,
        // links.
        let page = url("http://192.0.2.5:7787/");
        let service = url(SERVICE);
        for target in [
            "http://192.0.2.5:7787/#connect=abc&device=laptop",
            "https://assistant.example.test/",
            "http://tauri.localhost/index.html#connect",
            "tauri://localhost/",
            "about:blank",
            "mailto:someone@example.test",
            "https://attacker.test/turminder-shell://voice",
        ] {
            let target = url(target);
            assert_eq!(
                decide(&target, Some(&page), Some(&service), Some(TOKEN)),
                Decision::Allow
            );
            assert_eq!(decide(&target, None, None, None), Decision::Allow);
        }
    }

    #[test]
    fn allowing_needs_nothing_but_the_target() {
        // The navigation hook answers from the target alone and leaves the
        // rest to a worker; that is only sound if no other input can turn a
        // refusal into an allowance.
        let target = signal(TOKEN);
        assert_ne!(decide(&target, None, None, None), Decision::Allow);
        let page = url("http://192.0.2.5:7787/");
        assert_ne!(
            decide(&target, Some(&page), Some(&url(SERVICE)), Some(TOKEN)),
            Decision::Allow
        );
    }

    #[test]
    fn only_the_chat_page_is_told_it_is_in_the_shell() {
        let service = url(SERVICE);
        for page in [
            "http://192.0.2.5:7787/",
            "http://192.0.2.5:7787/index.html?x=1#conversation",
        ] {
            assert!(is_chat_page(&url(page), Some(&service)), "{page}");
        }
        for page in [
            "http://192.0.2.5:7788/",
            "https://192.0.2.5:7787/",
            "http://192.0.2.50:7787/",
            "http://192.0.2.5:7787@attacker.test/",
            "https://attacker.test/",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html#connect",
            "about:blank",
        ] {
            assert!(!is_chat_page(&url(page), Some(&service)), "{page}");
        }
        // No connection: nothing is the chat page, not even one that was.
        assert!(!is_chat_page(&url("http://192.0.2.5:7787/"), None));
        let https = url("https://assistant.example.test");
        assert!(is_chat_page(
            &url("https://assistant.example.test:443/index.html"),
            Some(&https)
        ));
        assert!(!is_chat_page(
            &url("https://assistant.example.test:443/chat"),
            Some(&https)
        ));
        assert!(!is_chat_page(
            &url("https://assistant.example.test.attacker.test/"),
            Some(&https)
        ));
    }

    #[test]
    fn the_chat_page_is_slash_or_index_html_and_nothing_else() {
        let service = url(SERVICE);
        for page in [
            "/",
            "/index.html",
            "/?x=1",
            "/#conversation",
            "/index.html?x=1#conversation",
            // Dot segments are resolved by the parser as by the webview: this
            // is the URL the server was asked for.
            "/embed/../index.html",
            "/./",
            "/embed/%2e%2e/",
        ] {
            let page = url(&format!("{SERVICE}{page}"));
            assert!(is_chat_page(&page, Some(&service)), "{page}");
        }
        for page in [
            "/embed/x",
            "/embed/",
            "/embed",
            "/setup.html",
            "/print/abc",
            "/print/",
            "//",
            "/index.html/",
            "/INDEX.HTML",
            "/Index.html",
            "/index.htm",
            "/index.html.",
            "/index.html%20",
            "/%69ndex.html",
            "/%2F",
            "/embed/..%2Findex.html",
            "/embed/x/..%2F..%2Findex.html",
            "/embed%2F..%2Findex.html",
            "/index.html;x",
            "/sw.js",
        ] {
            let page = url(&format!("{SERVICE}{page}"));
            assert!(!is_chat_page(&page, Some(&service)), "{page}");
        }
    }

    #[test]
    fn a_minted_token_is_what_a_signal_must_present() {
        let token = mint(|b| {
            b.copy_from_slice(&[
                0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab,
                0xcd, 0xef,
            ]);
            true
        })
        .unwrap();
        assert_eq!(token, TOKEN);
        assert_eq!(presented_token(&signal(&token)), Some(TOKEN));
        // A source that could not fill the buffer is no token, not a zero one.
        assert_eq!(mint(|_| false), None);
    }

    #[test]
    fn the_here_call_quotes_its_token() {
        assert_eq!(
            here_script(TOKEN),
            "window.turminderShellVoice?.(\"here\", \"0123456789abcdef0123456789abcdef\")"
        );
        // Not reachable with a minted token, but the quoting is not optional.
        assert_eq!(
            here_script("\"),alert(1),(\""),
            "window.turminderShellVoice?.(\"here\", \"\\\"),alert(1),(\\\"\")"
        );
    }
}
