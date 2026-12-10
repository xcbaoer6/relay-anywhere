//! Filesystem file store: one directory (the session work
//! directory) that viewer file transfers land in and are served
//! back from.
//!
//! Safety shape: callers only ever supply bare file names. A name
//! is rejected when it is empty, overlong, contains a path
//! separator or NUL, or equals "." / "..". The resolved path is
//! additionally required to sit directly inside the canonicalised
//! root before any read or write, so a name that somehow slipped a
//! separator through cannot escape the directory. Writes go to a
//! temporary sibling and are renamed into place, so a concurrent
//! reader never sees a half-written file.

use relay_engine_ports::{EngineError, FileInfo, FileStore, Result};
use std::path::PathBuf;

pub struct FsFileStore {
    root: PathBuf,
    max_bytes: u64,
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::new("invalid_name", message)
}

impl FsFileStore {
    /// Open (creating if needed) the store rooted at `root`.
    pub fn open(root: PathBuf, max_bytes: u64) -> Result<FsFileStore> {
        std::fs::create_dir_all(&root)
            .map_err(|e| EngineError::internal(format!("cannot create file store dir: {e}")))?;
        let root = std::fs::canonicalize(&root)
            .map_err(|e| EngineError::internal(format!("cannot resolve file store dir: {e}")))?;
        Ok(FsFileStore { root, max_bytes })
    }

    /// Validate a caller-supplied name without touching the file.
    pub fn validate_name(&self, name: &str) -> Result<()> {
        self.resolve(name).map(|_| ())
    }

    fn resolve(&self, name: &str) -> Result<PathBuf> {
        if name.is_empty()
            || name.len() > 255
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\')
            || name.contains('\0')
        {
            return Err(invalid(format!("not a bare file name: {name:?}")));
        }
        let path = self.root.join(name);
        if path.parent() != Some(self.root.as_path()) {
            return Err(invalid(format!("name escapes the store: {name:?}")));
        }
        Ok(path)
    }
}

impl FileStore for FsFileStore {
    fn store(&mut self, name: &str, data: &[u8]) -> Result<()> {
        if data.len() as u64 > self.max_bytes {
            return Err(EngineError::new(
                "too_large",
                format!("file is {} bytes, cap is {}", data.len(), self.max_bytes),
            ));
        }
        let path = self.resolve(name)?;
        let tmp = self.root.join(format!(".incoming-{}", std::process::id()));
        std::fs::write(&tmp, data)
            .map_err(|e| EngineError::internal(format!("cannot write file: {e}")))?;
        std::fs::rename(&tmp, &path)
            .map_err(|e| EngineError::internal(format!("cannot store file: {e}")))?;
        Ok(())
    }

    fn load(&mut self, name: &str) -> Result<Vec<u8>> {
        let path = self.resolve(name)?;
        let meta = std::fs::metadata(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                EngineError::new("not_found", format!("no file named {name:?}"))
            } else {
                EngineError::internal(format!("cannot stat file: {e}"))
            }
        })?;
        if !meta.is_file() {
            return Err(EngineError::new("not_found", format!("no file named {name:?}")));
        }
        if meta.len() > self.max_bytes {
            return Err(EngineError::new(
                "too_large",
                format!("file is {} bytes, cap is {}", meta.len(), self.max_bytes),
            ));
        }
        std::fs::read(&path).map_err(|e| EngineError::internal(format!("cannot read file: {e}")))
    }

    fn list(&mut self) -> Result<Vec<FileInfo>> {
        let mut out = Vec::new();
        let entries = std::fs::read_dir(&self.root)
            .map_err(|e| EngineError::internal(format!("cannot list file store: {e}")))?;
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(".incoming-") {
                continue;
            }
            out.push(FileInfo { name, size: meta.len() });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    fn max_bytes(&self) -> u64 {
        self.max_bytes
    }
}
