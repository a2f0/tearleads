//! A seeded script of what users do in the app, and a recording of how an API
//! answered it and what every device then shows.

use std::collections::BTreeMap;

use tearleads_proto::engine::v1 as pb;
use tearleads_sim::{
    AppApi, AppDevice, AppWorld, RequestMark, SimError, SimRequestOutcome, SimRequestRecord, SimRng,
};

pub(crate) const DEVICES: [&str; 2] = ["laptop", "phone"];

/// One thing a user does. Folders and notes are named by the order in which the
/// script creates them, and folder 0 is the root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Action {
    CreateFolder {
        parent: usize,
    },
    CreateNote {
        folder: usize,
    },
    Write {
        note: usize,
    },
    /// Both devices edit the note, and the other one is offline meanwhile.
    WriteApart {
        note: usize,
    },
    Attach {
        note: usize,
    },
    RenameFolder {
        folder: usize,
    },
    MoveFolder {
        folder: usize,
        to: usize,
    },
    MoveNote {
        note: usize,
        to: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Step {
    pub(crate) device: usize,
    pub(crate) action: Action,
}

/// Every kind of action once, then `extra` random ones.
pub(crate) fn script(seed: u64, extra: usize) -> Vec<Step> {
    use Action::{
        Attach, CreateFolder, CreateNote, MoveFolder, MoveNote, RenameFolder, Write, WriteApart,
    };
    let mut steps: Vec<Step> = [
        (0, CreateFolder { parent: 0 }),
        (1, CreateFolder { parent: 0 }),
        (0, CreateNote { folder: 1 }),
        (1, CreateFolder { parent: 1 }),
        (1, CreateNote { folder: 3 }),
        (1, Write { note: 0 }),
        (0, WriteApart { note: 0 }),
        (0, Attach { note: 1 }),
        (1, RenameFolder { folder: 1 }),
        (0, MoveNote { note: 0, to: 2 }),
        (1, MoveFolder { folder: 3, to: 2 }),
        // Refused: a folder cannot move into itself.
        (0, MoveFolder { folder: 2, to: 3 }),
    ]
    .into_iter()
    .map(|(device, action)| Step { device, action })
    .collect();
    let (mut folders, mut notes) = (4, 2);
    let mut rng = SimRng::new(seed);
    for _ in 0..extra {
        let mut pick = |count: usize| usize::try_from(rng.next_u64() % count as u64).unwrap();
        let device = pick(DEVICES.len());
        let action = match pick(8) {
            0 => {
                folders += 1;
                CreateFolder {
                    parent: pick(folders - 1),
                }
            }
            1 => {
                notes += 1;
                CreateNote {
                    folder: pick(folders),
                }
            }
            2 => Write { note: pick(notes) },
            3 => WriteApart { note: pick(notes) },
            4 => Attach { note: pick(notes) },
            5 => RenameFolder {
                folder: 1 + pick(folders - 1),
            },
            6 => MoveFolder {
                folder: 1 + pick(folders - 1),
                to: pick(folders),
            },
            _ => MoveNote {
                note: pick(notes),
                to: pick(folders),
            },
        };
        steps.push(Step { device, action });
    }
    steps
}

/// One answer of the API: the route, the status, the code of a refusal, and what
/// a change listing named.
pub(crate) type Answer = (String, SimRequestOutcome, Option<String>, Vec<String>);

/// What one device saw of one step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Seen {
    pub(crate) answers: Vec<Answer>,
    /// Folders, notes, text and files, one line each.
    pub(crate) screen: Vec<String>,
    /// What sync could not do, and is going to try again.
    pub(crate) errors: Vec<String>,
}

/// One step of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Recorded {
    pub(crate) step: String,
    /// What the app told the user, when it refused the action.
    pub(crate) refusal: Option<String>,
    pub(crate) devices: BTreeMap<&'static str, Seen>,
}

pub(crate) struct Run {
    world: AppWorld,
    folders: Vec<String>,
    notes: usize,
    edits: usize,
    recorded: Vec<Recorded>,
}

impl Run {
    /// Registers a user with `api`, and runs `steps` on their devices.
    pub(crate) fn record(
        seed: u64,
        start_ms: u64,
        api: &AppApi,
        steps: &[Step],
    ) -> Result<Vec<Recorded>, SimError> {
        let mut world = AppWorld::register(seed, &DEVICES, start_ms, api)?;
        let root = world.root_folder_id()?;
        world.start_all()?;
        let mut run = Self {
            world,
            folders: vec![root],
            notes: 0,
            edits: 0,
            recorded: Vec::new(),
        };
        run.observe("register".to_owned(), None, RequestMark::default())?;
        for step in steps {
            let mark = run.world.mark_requests()?;
            let refusal = run.act(step).err().map(|error| error.to_string());
            run.world.settle()?;
            for device in DEVICES {
                run.world.device(device)?.sync_now()?;
                run.world.settle()?;
            }
            run.observe(format!("{step:?}"), refusal, mark)?;
        }
        Ok(run.recorded)
    }

    fn observe(
        &mut self,
        step: String,
        refusal: Option<String>,
        mark: RequestMark,
    ) -> Result<(), SimError> {
        let mut devices = BTreeMap::new();
        for device in DEVICES {
            let sent = self.world.server()?.requests.since(mark, device);
            let answers = sent
                .into_iter()
                .map(|request| {
                    (
                        route_of(&request),
                        request.outcome,
                        request.code,
                        request.listed,
                    )
                })
                .collect();
            let root = self.folders[0].clone();
            let mut screen = Vec::new();
            let device_app = self.world.device(device)?;
            show_folder(device_app, &root, "", &mut screen)?;
            let errors = lane_errors(device_app)?;
            let seen = Seen {
                answers,
                screen,
                errors,
            };
            devices.insert(device, seen);
        }
        self.recorded.push(Recorded {
            step,
            refusal,
            devices,
        });
        Ok(())
    }

    fn act(&mut self, step: &Step) -> Result<(), SimError> {
        let name = DEVICES[step.device];
        let folder = |index: usize| self.folders[index].clone();
        match step.action {
            Action::CreateFolder { parent } => {
                let (parent, title) = (folder(parent), format!("Folder {}", self.folders.len()));
                let created = self.world.device(name)?.create_folder(&parent, &title)?;
                self.folders.push(created);
            }
            Action::CreateNote { folder: into } => {
                let (into, text) = (folder(into), format!("Note {}\n", self.notes));
                self.notes += 1;
                self.world.device(name)?.create_note(&into, &text)?;
            }
            Action::Write { note } => self.write(name, note)?,
            Action::WriteApart { note } => {
                let other = DEVICES[1 - step.device];
                self.world.device(other)?.go_offline()?;
                let written = self
                    .write(name, note)
                    .and_then(|()| self.write(other, note))
                    .and_then(|()| self.world.settle());
                self.world.device(other)?.go_online()?;
                written?;
            }
            Action::Attach { note } => {
                let file = format!("file-{}.txt", self.edits);
                self.edits += 1;
                let (local_id, _) = self.find(name, note)?;
                let device = self.world.device(name)?;
                device.attach_file(&local_id, &file, file.as_bytes())?;
            }
            Action::RenameFolder { folder: renamed } => {
                let (id, title) = (folder(renamed), format!("Folder {renamed} v{}", self.edits));
                self.edits += 1;
                self.world.device(name)?.rename_folder(&id, &title)?;
            }
            Action::MoveFolder { folder: moved, to } => {
                let (id, to) = (folder(moved), folder(to));
                self.world.device(name)?.move_folder(&id, &to)?;
            }
            Action::MoveNote { note, to } => {
                let to = folder(to);
                let (local_id, from) = self.find(name, note)?;
                self.world
                    .device(name)?
                    .move_document(&local_id, &from, &to)?;
            }
        }
        Ok(())
    }

    /// Adds a line to a note, which keeps the first line as its title.
    fn write(&mut self, name: &str, note: usize) -> Result<(), SimError> {
        let (local_id, _) = self.find(name, note)?;
        let device = self.world.device(name)?;
        let text = format!(
            "{}edit {} on {name}\n",
            text_of(device, &local_id)?,
            self.edits
        );
        self.edits += 1;
        device.write_text(&local_id, &text)
    }

    /// The local ID of a note on one device, and the folder that shows it.
    fn find(&mut self, name: &str, note: usize) -> Result<(String, String), SimError> {
        let title = format!("Note {note}");
        for folder in self.folders.clone() {
            let shown = explorer(self.world.device(name)?, &folder)?;
            if let Some(found) = shown.documents.iter().find(|item| item.title == title) {
                return Ok((found.local_id.clone(), folder));
            }
        }
        Err(SimError::Internal(format!("{name} does not show {title}")))
    }
}

/// Each object store has its own paths, so only the method counts there.
fn route_of(request: &SimRequestRecord) -> String {
    let route = &request.route;
    match route.split_once(" /object-store/") {
        Some((method, _)) => format!("{method} the object store"),
        None => route.clone(),
    }
}

fn explorer(device: &mut AppDevice, folder: &str) -> Result<pb::ExplorerSliceState, SimError> {
    let params = pb::ExplorerSliceParams {
        organization_id: None,
        container_id: Some(folder.to_owned()),
        search_query: None,
        limit: None,
    };
    Ok(device.slice(params)?.state)
}

fn lane_errors(device: &mut AppDevice) -> Result<Vec<String>, SimError> {
    let queues = device.slice(pb::SyncQueuesSliceParams::default())?.state;
    let status = queues.sync_status.unwrap_or_default();
    let mut errors: Vec<String> = status
        .last_lane_errors
        .iter()
        .map(|error| format!("{error:?}"))
        .collect();
    errors.sort();
    Ok(errors)
}

fn document(device: &mut AppDevice, id: &str) -> Result<pb::ReadDocumentResponse, SimError> {
    let params = pb::DocumentSessionSliceParams {
        local_id: Some(id.to_owned()),
    };
    device
        .slice(params)?
        .state
        .document
        .take()
        .ok_or_else(|| SimError::Internal(format!("no document {id}")))
}

fn text_of(device: &mut AppDevice, id: &str) -> Result<String, SimError> {
    Ok(document(device, id)?.text.clone())
}

/// Lists a folder as a user sees it, and everything below it.
fn show_folder(
    device: &mut AppDevice,
    id: &str,
    path: &str,
    screen: &mut Vec<String>,
) -> Result<(), SimError> {
    let shown = explorer(device, id)?;
    let mut lines = Vec::new();
    for note in &shown.documents {
        let opened = document(device, &note.local_id)?;
        let (title, text) = (&note.title, &opened.text);
        lines.push(format!("{path}/{title} {text:?}"));
        for file in &opened.attachments {
            let bytes = device.read_file(&note.local_id, &file.name)?;
            let content = bytes.as_deref().map(String::from_utf8_lossy);
            lines.push(format!("{path}/{title} file {}: {content:?}", file.name));
        }
    }
    lines.sort();
    screen.append(&mut lines);
    let mut folders: Vec<(String, String)> = shown
        .containers
        .iter()
        .filter(|folder| folder.parent_id.as_deref() == Some(id))
        .map(|folder| {
            let name = folder.display_name.clone().unwrap_or_default();
            (name, folder.id.clone())
        })
        .collect();
    folders.sort();
    for (name, folder) in folders {
        let path = format!("{path}/{name}");
        screen.push(format!("{path}/"));
        show_folder(device, &folder, &path, screen)?;
    }
    Ok(())
}
