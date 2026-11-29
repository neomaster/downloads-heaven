// Impede a janela extra de console no Windows em release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    downloads_heaven_lib::run();
}
