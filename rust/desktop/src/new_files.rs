use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// What a path holds, so that a moved or replaced entry is noticed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Identity {
    volume: u64,
    index: u64,
    is_folder: bool,
    /// A volume can give the index of a deleted file to the next one.
    size_and_birth: Option<(u64, Option<SystemTime>)>,
}

impl Identity {
    fn new(volume: u64, index: u64, metadata: &fs::Metadata) -> Self {
        let is_folder = metadata.is_dir();
        Self {
            volume,
            index,
            is_folder,
            size_and_birth: (!is_folder).then(|| (metadata.len(), metadata.created().ok())),
        }
    }

    #[cfg(unix)]
    fn of_open_file(file: &File) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        Ok(Self::new(metadata.dev(), metadata.ino(), &metadata))
    }

    /// Describes the entry itself when it is a link.
    #[cfg(unix)]
    fn at(path: &Path) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = fs::symlink_metadata(path)?;
        Ok(Self::new(metadata.dev(), metadata.ino(), &metadata))
    }

    #[cfg(windows)]
    fn of_open_file(file: &File) -> io::Result<Self> {
        let information = winapi_util::file::information(file)?;
        Ok(Self::new(
            information.volume_serial_number(),
            information.file_index(),
            &file.metadata()?,
        ))
    }

    /// Describes the entry itself when it is a link.
    #[cfg(windows)]
    fn at(path: &Path) -> io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let entry = fs::OpenOptions::new()
            .access_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        Self::of_open_file(&entry)
    }
}

/// Writes files, given as relative paths with `/`, that must all be new: the
/// volume decides which names are the same (`straße` and `strasse` on APFS). On
/// any failure it removes what it created.
///
/// Another program can change `root` meanwhile. Nothing is written or removed
/// unless its folders are the ones this call saw, and only what this call created
/// is removed.
///
/// A process that keeps swapping folders can still win between a check and the
/// next call, which both take a path: a failed import can then delete files
/// elsewhere that have the same names.
pub fn write_new_files<P, C>(root: &Path, files: impl IntoIterator<Item = (P, C)>) -> io::Result<()>
where
    P: AsRef<str>,
    C: AsRef<[u8]>,
{
    let mut tree = NewFiles {
        root,
        folders: HashMap::from([(root.to_path_buf(), Identity::at(root)?)]),
        created: Vec::new(),
    };
    let result = files
        .into_iter()
        .try_for_each(|(path, content)| tree.write(path.as_ref(), content.as_ref()));
    if result.is_err() {
        tree.remove_created();
    }
    result
}

struct NewFiles<'a> {
    root: &'a Path,
    folders: HashMap<PathBuf, Identity>,
    created: Vec<(PathBuf, Identity)>,
}

impl NewFiles<'_> {
    fn has_same_folders(&self, entry: &Path) -> bool {
        for folder in entry.ancestors().skip(1) {
            let known = self.folders.get(folder);
            if known.is_none() || Identity::at(folder).ok().as_ref() != known {
                return false;
            }
            if folder == self.root {
                return true;
            }
        }
        false
    }

    fn require_same_folders(&self, entry: &Path) -> io::Result<()> {
        if self.has_same_folders(entry) {
            Ok(())
        } else {
            Err(io::Error::other("a folder changed while importing"))
        }
    }

    fn add_folder(&mut self, folder: &Path) -> io::Result<()> {
        self.require_same_folders(folder)?;
        let is_new = match fs::create_dir(folder) {
            Ok(()) => true,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => false,
            Err(error) => return Err(error),
        };
        let identity = Identity::at(folder)?;
        if !identity.is_folder {
            return Err(ErrorKind::NotADirectory.into());
        }
        self.folders.insert(folder.to_path_buf(), identity);
        if is_new {
            self.created.push((folder.to_path_buf(), identity));
        }
        Ok(())
    }

    fn write(&mut self, path: &str, content: &[u8]) -> io::Result<()> {
        let mut entry = self.root.to_path_buf();
        let mut segments = path.split('/').peekable();
        while let Some(segment) = segments.next() {
            entry.push(segment);
            if segments.peek().is_some() && !self.folders.contains_key(&entry) {
                self.add_folder(&entry)?;
            }
        }
        self.require_same_folders(&entry)?;
        let mut file = File::create_new(&entry)?;
        // If the folder was swapped before the file was created, stop here.
        let written = self
            .require_same_folders(&entry)
            .and_then(|()| file.write_all(content));
        self.created.push((entry, Identity::of_open_file(&file)?));
        written
    }

    fn remove_created(&self) {
        for (entry, identity) in self.created.iter().rev() {
            if !self.has_same_folders(entry) || Identity::at(entry).ok() != Some(*identity) {
                continue;
            }
            // A folder with something else inside stays.
            let _ = if identity.is_folder {
                fs::remove_dir(entry)
            } else {
                fs::remove_file(entry)
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Folders {
        base: PathBuf,
        root: PathBuf,
        theirs: PathBuf,
        moved: PathBuf,
    }

    impl Folders {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let base = fs::canonicalize(std::env::temp_dir())
                .expect("temp folder")
                .join(format!(
                    "lingua-new-files-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
            let folders = Self {
                root: base.join("project"),
                theirs: base.join("theirs"),
                moved: base.join("moved"),
                base,
            };
            fs::create_dir_all(&folders.root).expect("root");
            fs::create_dir(&folders.theirs).expect("theirs");
            folders
        }

        /// Writes the paths; what `during` does happens before the last one.
        fn write(&self, paths: &[&str], during: impl Fn()) -> io::Result<()> {
            let last = paths.len() - 1;
            let files = paths.iter().enumerate().map(|(index, path)| {
                if index == last {
                    during();
                }
                (path, "imported")
            });
            write_new_files(&self.root, files)
        }

        fn move_away(&self, name: &str) {
            fs::rename(self.root.join(name), &self.moved).expect("move");
        }
    }

    impl Drop for Folders {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(folder)
            .expect("folder")
            .map(|entry| entry.expect("entry").file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn unwritable() -> String {
        "x".repeat(300)
    }

    #[test]
    fn removes_everything_it_created_when_a_file_cannot_be_written() {
        let folders = Folders::new();
        let paths = ["src/lib/a.txt", "b.txt", &unwritable()];
        assert!(folders.write(&paths, || {}).is_err());
        assert!(names(&folders.root).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn deletes_nothing_through_a_created_folder_that_became_a_link() {
        use std::os::unix::fs::symlink;
        let folders = Folders::new();
        fs::write(folders.theirs.join("a.txt"), "theirs").expect("their file");
        let written = folders.write(&["src/a.txt", &unwritable()], || {
            folders.move_away("src");
            symlink(&folders.theirs, folders.root.join("src")).expect("link");
        });
        assert!(written.is_err());
        assert_eq!(names(&folders.theirs), ["a.txt"]);

        // The files are the created ones, but the folder is now elsewhere.
        let folders = Folders::new();
        let written = folders.write(&["src/a.txt", &unwritable()], || {
            folders.move_away("src");
            symlink(&folders.moved, folders.root.join("src")).expect("link");
        });
        assert!(written.is_err());
        assert_eq!(names(&folders.moved), ["a.txt"]);
    }

    #[test]
    fn leaves_what_another_program_put_in_place_of_a_created_file() {
        let folders = Folders::new();
        let theirs = folders.theirs.join("a.txt");
        fs::write(&theirs, "their text").expect("their file");
        let written = folders.write(&["a.txt", "b.txt", &unwritable()], || {
            fs::rename(&theirs, folders.root.join("a.txt")).expect("replace");
        });
        assert!(written.is_err());
        assert_eq!(names(&folders.root), ["a.txt"]);
        let kept = fs::read_to_string(folders.root.join("a.txt")).expect("kept");
        assert_eq!(kept, "their text");
    }

    #[test]
    fn leaves_a_created_folder_that_has_something_else_inside() {
        let folders = Folders::new();
        let written = folders.write(&["src/a.txt", &unwritable()], || {
            fs::write(folders.root.join("src/mine.txt"), "").expect("mine");
        });
        assert!(written.is_err());
        assert_eq!(names(&folders.root.join("src")), ["mine.txt"]);
    }

    #[test]
    fn writes_nothing_into_a_folder_that_was_swapped() {
        for last in ["src/b.txt", "src/lib/b.txt"] {
            let folders = Folders::new();
            let written = folders.write(&["src/a.txt", last], || {
                folders.move_away("src");
                fs::create_dir(folders.root.join("src")).expect("swap");
            });
            assert!(written.is_err());
            assert!(names(&folders.root.join("src")).is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn writes_nothing_through_a_link() {
        use std::os::unix::fs::symlink;
        for last in ["src/b.txt", "src/lib/b.txt"] {
            let folders = Folders::new();
            let written = folders.write(&["src/a.txt", last], || {
                folders.move_away("src");
                symlink(&folders.theirs, folders.root.join("src")).expect("link");
            });
            assert!(written.is_err());
            assert!(names(&folders.theirs).is_empty());
        }

        let folders = Folders::new();
        let written = folders.write(&["a.txt", "b.txt"], || {
            fs::rename(&folders.root, &folders.moved).expect("move");
            symlink(&folders.theirs, &folders.root).expect("link");
        });
        assert!(written.is_err());
        assert!(names(&folders.theirs).is_empty());

        let folders = Folders::new();
        symlink(&folders.theirs, folders.root.join("src")).expect("link");
        assert!(folders.write(&["src/a.txt"], || {}).is_err());
        assert!(names(&folders.theirs).is_empty());
    }
}
