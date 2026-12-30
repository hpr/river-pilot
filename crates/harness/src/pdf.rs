//! PDF attachments on their way to a model. History keeps only a staged
//! file's path (`Content::InputText::attached_pdf`); each request reads the
//! file again (`expand`), so a thread's database never holds the bytes. A
//! file that is gone, is not a PDF, or does not fit goes as the text line
//! naming it, as every attachment did before.

use std::{io::Read as _, path::Path};

use anyhow::{Context as _, Result};

use crate::{
    dialect::Dialect,
    item::{Content, Item, data_url},
    responses::Request,
};

/// The most PDF bytes one request carries, before base64. Anthropic takes
/// requests of at most 32 MB; base64 makes 16 MiB about 22 MB, which leaves
/// room for the rest of the thread.
pub const MAX_PDF_BYTES: u64 = 16 * 1024 * 1024;

const MAGIC: &[u8] = b"%PDF-";

/// Whether `path` is a regular file that starts with the PDF header.
pub fn is_pdf_file(path: &Path) -> bool {
    if !fs_err::metadata(path).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    let Ok(file) = fs_err::File::open(path) else {
        return false;
    };
    let mut head = [0u8; MAGIC.len()];
    file.take(MAGIC.len() as u64).read_exact(&mut head).is_ok() && head == MAGIC
}

/// The PDF bytes a request to a server that reads `dialect` may carry: none
/// unless it reads PDFs (`Dialect::native_pdf`), else `MAX_PDF_BYTES`, and
/// no more than half the service's request limit after base64
/// (`Dialect::max_request_bytes`).
pub fn budget(dialect: &Dialect) -> u64 {
    if !dialect.native_pdf {
        return 0;
    }
    dialect
        .max_request_bytes
        .map_or(MAX_PDF_BYTES, |limit| MAX_PDF_BYTES.min(limit / 8 * 3))
}

/// Puts a `Content::InputFile` after each part of `request` that names a
/// PDF, newest first while their bytes fit in `budget`, and clears every
/// `attached_pdf`. An older PDF past the budget, or a file that is gone, not
/// a regular file, or not a PDF, keeps only its text.
pub fn expand(request: &mut Request, mut budget: u64) {
    for item in request.input.iter_mut().rev() {
        let Item::Message(message) = item else {
            continue;
        };
        for index in (0..message.content.len()).rev() {
            let Content::InputText { attached_pdf, .. } = &mut message.content[index] else {
                continue;
            };
            let Some(path) = attached_pdf.take() else {
                continue;
            };
            let Some(bytes) = read(&path, budget) else {
                continue;
            };
            budget -= bytes.len() as u64;
            message.content.insert(
                index + 1,
                Content::InputFile {
                    filename: filename(&path),
                    file_data: data_url("application/pdf", &bytes),
                },
            );
        }
    }
}

/// `request` with its PDFs expanded for a server that reads `dialect`, read
/// off the async runtime; `None` when it names no PDF or the server reads
/// none, and the request goes as it is.
pub(crate) async fn expanded(request: &Request, dialect: &Dialect) -> Result<Option<Request>> {
    let budget = budget(dialect);
    if budget == 0 || !names_pdf(&request.input) {
        return Ok(None);
    }
    let mut request = request.clone();
    tokio::task::spawn_blocking(move || {
        expand(&mut request, budget);
        Some(request)
    })
    .await
    .context("reading a request's PDF attachments")
}

/// Whether any message of `items` names a staged PDF.
pub fn names_pdf(items: &[Item]) -> bool {
    items.iter().any(|item| {
        matches!(item, Item::Message(message)
            if message.content.iter().any(Content::has_attached_pdf))
    })
}

/// The bytes at `path` when it is a regular file of at most `limit` bytes
/// that starts with the PDF header.
fn read(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let meta = fs_err::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    fs_err::File::open(path)
        .ok()?
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= limit && bytes.starts_with(MAGIC)).then_some(bytes)
}

/// What a PDF is called on the wire: its file's name, without the
/// directories that hold it.
fn filename(path: &Path) -> String {
    let name: String = path
        .file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    if name.is_empty() {
        "document.pdf".to_owned()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(input: Vec<Item>) -> Request {
        Request {
            model: "m".into(),
            instructions: String::new(),
            input,
            tools: Vec::new(),
            effort: None,
            thread: None,
            tools_read_only: false,
            force_tools_none: false,
            web_search: None,
        }
    }

    fn attached(path: &Path) -> Item {
        Item::user(vec![
            Content::input_text("Read these."),
            Content::attached_pdf_text(format!("Attached file: {}", path.display()), path.into()),
        ])
    }

    fn files(request: &Request) -> Vec<(String, String)> {
        request
            .input
            .iter()
            .filter_map(|item| match item {
                Item::Message(message) => Some(&message.content),
                _ => None,
            })
            .flatten()
            .filter_map(|part| match part {
                Content::InputFile {
                    filename,
                    file_data,
                } => Some((filename.clone(), file_data.clone())),
                _ => None,
            })
            .collect()
    }

    fn native() -> Dialect {
        Dialect {
            native_pdf: true,
            ..Dialect::default()
        }
    }

    #[test]
    fn a_pdf_goes_after_its_text_line_and_its_path_never_does() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.pdf");
        fs_err::write(&path, b"%PDF-1.7\nbody").unwrap();
        assert!(is_pdf_file(&path));
        let mut sent = request(vec![attached(&path)]);
        expand(&mut sent, budget(&native()));
        let Item::Message(message) = &sent.input[0] else {
            panic!("not a message");
        };
        assert!(!message.content.iter().any(Content::has_attached_pdf));
        assert_eq!(
            message.content[1],
            Content::input_text(format!("Attached file: {}", path.display()))
        );
        assert_eq!(
            message.content[2],
            Content::InputFile {
                filename: "report.pdf".into(),
                file_data: data_url("application/pdf", b"%PDF-1.7\nbody"),
            }
        );
        let wire = serde_json::to_value(&message.content[2]).unwrap();
        assert_eq!(wire["type"], "input_file");
        assert!(
            wire["file_data"]
                .as_str()
                .unwrap()
                .starts_with("data:application/pdf;base64,")
        );
    }

    #[test]
    fn a_missing_non_pdf_or_oversized_file_keeps_only_its_text() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("gone.pdf");
        let fake = dir.path().join("fake.pdf");
        fs_err::write(&fake, b"not a pdf").unwrap();
        let large = dir.path().join("large.pdf");
        fs_err::write(&large, b"%PDF-1.7 larger than the budget").unwrap();
        assert!(!is_pdf_file(&missing));
        assert!(!is_pdf_file(&fake));
        assert!(!is_pdf_file(dir.path()));
        let mut sent = request(vec![attached(&missing), attached(&fake), attached(&large)]);
        expand(&mut sent, 16);
        assert!(files(&sent).is_empty());
        assert!(!names_pdf(&sent.input));
        let text = serde_json::to_string(&sent.input).unwrap();
        assert!(
            text.contains("gone.pdf") && text.contains("fake.pdf") && text.contains("large.pdf")
        );
        assert!(!text.contains("attached_pdf"));
    }

    #[test]
    fn the_newest_pdfs_take_the_budget_and_older_ones_go_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old.pdf");
        let new = dir.path().join("new.pdf");
        fs_err::write(&old, b"%PDF-old-bytes").unwrap();
        fs_err::write(&new, b"%PDF-new-bytes").unwrap();
        let mut sent = request(vec![attached(&old), attached(&new)]);
        expand(&mut sent, 20);
        assert_eq!(
            files(&sent),
            [(
                "new.pdf".to_owned(),
                data_url("application/pdf", b"%PDF-new-bytes")
            )]
        );
        let mut both = request(vec![attached(&old), attached(&new)]);
        expand(&mut both, 28);
        assert_eq!(files(&both).len(), 2);
    }

    #[test]
    fn a_server_that_reads_no_pdf_gets_none() {
        assert_eq!(budget(&Dialect::default()), 0);
        assert_eq!(budget(&native()), MAX_PDF_BYTES);
        let limited = Dialect {
            max_request_bytes: Some(8 * 1024 * 1024),
            ..native()
        };
        assert_eq!(budget(&limited), 3 * 1024 * 1024);
    }

    #[test]
    fn each_wire_api_sends_an_expanded_pdf_in_its_own_shape() {
        use base64::Engine as _;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("report.pdf");
        let bytes = b"%PDF-1.7\nbody";
        fs_err::write(&path, bytes).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        let line = format!("Attached file: {}", path.display());
        let parts = |body: &serde_json::Value, list: &str| -> Vec<serde_json::Value> {
            body[list]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|entry| entry["content"].as_array())
                .flatten()
                .cloned()
                .collect()
        };

        let mut sent = request(vec![attached(&path)]);
        for body in [
            crate::chat::body(&sent, &Dialect::default()),
            sent.body_for(&Dialect::default()),
            crate::messages::body(&sent).unwrap(),
            crate::interactions::body(&sent).unwrap(),
        ] {
            let wire = body.to_string();
            assert!(wire.contains("report.pdf"), "{wire}");
            assert!(
                !wire.contains("attached_pdf") && !wire.contains(&data),
                "{wire}"
            );
        }

        expand(&mut sent, budget(&native()));
        let messages = parts(&crate::messages::body(&sent).unwrap(), "messages");
        let at = messages
            .iter()
            .position(|block| block["text"] == line.as_str())
            .unwrap();
        assert_eq!(
            messages[at + 1],
            serde_json::json!({"type": "document", "source": {
                "type": "base64", "media_type": "application/pdf", "data": data,
            }})
        );
        let responses = parts(&sent.body_for(&Dialect::default()), "input");
        assert!(responses.contains(&serde_json::json!({
            "type": "input_file",
            "filename": "report.pdf",
            "file_data": format!("data:application/pdf;base64,{data}"),
        })));
        let interactions = parts(&crate::interactions::body(&sent).unwrap(), "input");
        assert!(interactions.contains(&serde_json::json!({
            "type": "document", "mime_type": "application/pdf", "data": data,
        })));
        let omitted = crate::interactions::body_omitting_images(&sent, sent.input.len()).unwrap();
        assert!(!omitted.to_string().contains(&data));
        assert!(omitted.to_string().contains("report.pdf"));
        let chat = crate::chat::body(&sent, &Dialect::default()).to_string();
        assert!(!chat.contains(&data) && chat.contains("report.pdf"));
    }

    #[test]
    fn a_wire_filename_holds_no_directory_or_control_character() {
        assert_eq!(filename(Path::new("/home/someone/docs/a\nb.pdf")), "ab.pdf");
        assert_eq!(filename(Path::new("/")), "document.pdf");
    }
}
