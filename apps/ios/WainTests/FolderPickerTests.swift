import XCTest
@testable import Wain

/// `FolderListing`, as `browse_folders` answers it.
final class FolderPickerTests: XCTestCase {
    func testListingDecodes() throws {
        let json = #"{"path":"/Users/me","parent":"/Users","folders":[{"name":"code","path":"/Users/me/code"},{"name":"docs","path":"/Users/me/docs"}]}"#
        let listing = try JSONDecoder().decode(FolderListing.self, from: Data(json.utf8))

        XCTAssertEqual(listing.path, "/Users/me")
        XCTAssertEqual(listing.parent, "/Users")
        XCTAssertEqual(listing.folders.map(\.name), ["code", "docs"])
        XCTAssertEqual(listing.folders.first?.id, "/Users/me/code")
    }

    /// The root has no parent, and a reply missing its list is an empty folder
    /// rather than a decode that takes the whole picker down.
    func testRootAndMissingList() throws {
        let listing = try JSONDecoder().decode(FolderListing.self, from: Data(#"{"path":"/"}"#.utf8))

        XCTAssertNil(listing.parent)
        XCTAssertTrue(listing.folders.isEmpty)
    }
}
