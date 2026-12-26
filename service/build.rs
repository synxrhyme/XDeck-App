// Embeds the app icon and a readable name into xdeck-service.exe, so Task Manager
// (processes and the autostart list) shows "XDeck Service" with the XDeck icon.
fn main() {
    println!("cargo:rerun-if-changed=../icon.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    {
        // cross builds from Linux use x86_64-w64-mingw32-windres, Windows builds rc.exe
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../icon.ico")
            .set("FileDescription", "XDeck Service")
            .set("ProductName", "XDeck")
            .set("CompanyName", "synxrhyme")
            .set("OriginalFilename", "xdeck-service.exe")
            .set("LegalCopyright", "synxrhyme");
        res.compile().expect("embedding icon/version info (needs rc.exe from the Windows SDK)");
    }
}
