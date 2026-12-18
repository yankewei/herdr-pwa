fn main() {
    println!("cargo:rerun-if-changed=../../web/dist");
    println!("cargo:rerun-if-changed=../../mods/herdr-pwa/mod.json");
    println!("cargo:rerun-if-changed=../../mods/herdr-pwa/main.js");
    println!("cargo:rerun-if-changed=../../mods/herdr-pwa/config.js");
    println!("cargo:rerun-if-changed=../../mods/herdr-pwa/remote.svg");
}
