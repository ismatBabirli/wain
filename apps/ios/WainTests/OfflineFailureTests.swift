import XCTest
@testable import Wain

/// Offline hides the toasts it explains, and only those (#149).
final class OfflineFailureTests: XCTestCase {
    func testConnectionFailuresAreOfflines() {
        for e in ["Not connected", "Reconnecting", "Disconnected", "The server took too long to answer send_msg",
                  "The request timed out.", "The Internet connection appears to be offline.",
                  "Could not connect to the server.", "A server with the specified hostname could not be found.",
                  "The network connection was lost.", "cancelled",
                  "An SSL error has occurred and a secure connection to the server cannot be made."] {
            XCTAssertTrue(offlineFailure(e), e)
        }
    }

    /// The vector the relay wire pins: sixty-four `a`s derive this hostname on every platform (#423).
    func testTokenDerivesItsRelayHostname() {
        XCTAssertEqual(derivedRelayURL(token: String(repeating: "a", count: 64)), "wss://96jau16ctc5cevul.relay.wainhq.com")
        XCTAssertNil(derivedRelayURL(token: "not-a-token"))
        XCTAssertTrue(migratable("wss://abc.def.opentunnel.xyz"))
        XCTAssertTrue(migratable("wss://abc.relay.wainhq.com"))
        XCTAssertFalse(migratable("wss://192.168.1.20:7417"))
        XCTAssertFalse(migratable("wss://box.example.ts.net"))
    }

    func testServerAnswersStay() {
        for e in ["Session not found", "Wait for this turn to finish before switching to Codex.",
                  "The upload was refused (413)", "wrong token"] {
            XCTAssertFalse(offlineFailure(e), e)
        }
    }
}
