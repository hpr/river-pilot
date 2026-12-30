//! The Dock's icon while a theme that has one of its own is worn. The window
//! says which theme it wears; the icon is one this build carries, never a
//! path or bytes the window hands over. It is the running app's icon alone:
//! the bundle's icon, which Finder and a closed app show, is not touched, and
//! taking the theme off puts the bundle's icon back.

use tauri::AppHandle;

/// The Genesis theme's icon: `icons/Sortie.icon` compiled to its `.icns`
/// form (`icons/README.md` says how).
const SORTIE: &[u8] = include_bytes!("../icons/Sortie.icns");

/// The blue DEV icon worn by running development builds (`0.0.0-dev` / `0.1.0`),
/// bypassing macOS LaunchServices bundle-ID icon caching and Dark Icon tinting.
const DEVELOPMENT: &[u8] = include_bytes!("../icons/development.icns");

/// The icon `theme` wears in the Dock: `None` falls back to `default` (the
/// blue `DEV` icon on development builds, or the bundle's own icon on releases).
fn icon_of(
    theme: Option<&str>,
    default: Option<&'static [u8]>,
) -> Result<Option<&'static [u8]>, String> {
    match theme {
        None => Ok(default),
        Some("sortie") => Ok(Some(SORTIE)),
        Some(other) => Err(format!("no Dock icon for the theme {other:?}")),
    }
}

fn default_icon(app: &AppHandle) -> Option<&'static [u8]> {
    crate::update::development_version(&app.package_info().version.to_string())
        .then_some(DEVELOPMENT)
}

/// Applies the default Dock icon on startup when this build is a development build.
#[cfg(target_os = "macos")]
pub fn install_default(app: &AppHandle) {
    if let Some(icon) = default_icon(app) {
        macos::wear(Some(icon));
    }
}

/// Wears `theme`'s icon in the Dock, or with no theme the build's default icon.
/// Only macOS has an icon a running app can change; elsewhere this checks
/// the theme's name and does nothing.
#[tauri::command]
pub fn set_dock_icon(app: AppHandle, theme: Option<String>) -> Result<(), String> {
    let icon = icon_of(theme.as_deref(), default_icon(&app))?;
    #[cfg(target_os = "macos")]
    {
        app.run_on_main_thread(move || macos::wear(icon))
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, icon);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;

    use objc2::runtime::AnyObject;

    /// Sets the running app's icon to `icon`'s image, or back to the
    /// bundle's with none. Bytes AppKit cannot read as an image leave the
    /// bundle's icon in place.
    pub fn wear(icon: Option<&'static [u8]>) {
        // SAFETY: called on the main thread, where AppKit is used.
        // `sharedApplication` returns the live NSApplication. `dataWithBytes:length:`
        // copies `bytes`, which outlive the call. `alloc` then `initWithData:`
        // returns an NSImage this code owns, or nil, and
        // `setApplicationIconImage:` takes an NSImage or nil and keeps its own
        // reference, so the one owned here is released after it.
        unsafe {
            let app: *mut AnyObject =
                objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
            let image: *mut AnyObject = match icon {
                Some(bytes) => {
                    let data: *mut AnyObject = objc2::msg_send![
                        objc2::class!(NSData),
                        dataWithBytes: bytes.as_ptr().cast::<c_void>(),
                        length: bytes.len(),
                    ];
                    let image: *mut AnyObject = objc2::msg_send![objc2::class!(NSImage), alloc];
                    objc2::msg_send![image, initWithData: data]
                }
                None => std::ptr::null_mut(),
            };
            let () = objc2::msg_send![app, setApplicationIconImage: image];
            if !image.is_null() {
                let () = objc2::msg_send![image, release];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_theme_with_an_icon_has_one() {
        assert_eq!(icon_of(None, None), Ok(None));
        assert_eq!(icon_of(None, Some(DEVELOPMENT)), Ok(Some(DEVELOPMENT)));
        assert!(icon_of(Some("sortie"), None).is_ok_and(|icon| icon.is_some()));
        assert!(icon_of(Some("mac"), None).is_err());
        assert!(icon_of(Some("../../etc/passwd"), None).is_err());
    }

    #[test]
    fn the_icon_carried_is_an_icns_file() {
        // An `.icns` file starts with its magic and its own length.
        for bytes in [SORTIE, DEVELOPMENT] {
            assert_eq!(&bytes[..4], b"icns");
            let length = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
            assert_eq!(length as usize, bytes.len());
        }
    }
}
