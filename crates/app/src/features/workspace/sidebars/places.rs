//! Places, under the workspaces: where to start without typing a path.
//! Projects (the workspaces, then the recent folders no workspace is open
//! at), Favourites (folders starred in the explorer) and This computer (the
//! drives on Windows; the home folder and `/` elsewhere). A folder or drive
//! opens the explorer there; a workspace goes to it and opens one more
//! agent. The compact rail keeps one button that opens the explorer.

use super::super::badge::workspace_avatar;
use super::parts::ROW;
use super::*;
use crate::features::workspaces::IGNORE_CASE;
use crate::shared::language;
use gentle_core::remote_machines::folder_group;

/// A place row's indent under its group's name.
const PLACE_INDENT: f32 = 8.;

/// What Places lists besides the workspaces.
#[derive(Default)]
pub(in crate::features::workspace) struct Places {
    /// Folders starred as Favourites, in the order starred.
    pub favourites: Vec<String>,
    /// This computer's drives (`C:/`), read off the UI thread; Windows only.
    pub drives: Vec<String>,
}

impl Places {
    /// Favourites as saved, the drives still to read.
    pub fn load() -> Self {
        Self {
            favourites: crate::features::workspaces::favourites::load(),
            drives: Vec::new(),
        }
    }
}

impl Workspace {
    /// Read this computer's drives again, off the UI thread (a removable
    /// one is asked whether it holds a medium): at launch and whenever the
    /// window comes back to the front, as one may have been plugged in.
    pub(in crate::features::workspace) fn refresh_drives(&mut self, cx: &mut Context<Self>) {
        if !cfg!(windows) {
            return;
        }
        let read = cx
            .background_executor()
            .spawn(async { pi_rpc::remote::relay::drive_roots() });
        cx.spawn(async move |this, cx| {
            let drives = read.await;
            let _ = this.update(cx, |this, cx| {
                if this.places.drives != drives {
                    this.places.drives = drives;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Read Favourites again, off the UI thread, when the window comes back
    /// to the front: this machine's server writes the same file for the
    /// phone. One that doesn't read keeps the list shown.
    pub(in crate::features::workspace) fn refresh_favourites(&mut self, cx: &mut Context<Self>) {
        let read = cx
            .background_executor()
            .spawn(async { crate::features::workspaces::favourites::reload() });
        cx.spawn(async move |this, cx| {
            let Some(favourites) = read.await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.places.favourites == favourites {
                    return;
                }
                this.places.favourites = favourites.clone();
                if let Some((Overlay::Explorer(view), _)) = &this.overlay {
                    view.update(cx, |view, cx| view.set_favourites(favourites, cx));
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The recent folders no workspace is open at, most recent first.
    /// Compared as text (no disk access while drawing): a folder gone
    /// since still lists, and the explorer says so when opened.
    pub(super) fn recent_projects(&self) -> Vec<PathBuf> {
        let roots: Vec<String> = self
            .spaces
            .iter()
            .map(|space| folder_group(&space.root.to_string_lossy(), IGNORE_CASE).0)
            .collect();
        self.recent_folders
            .iter()
            .filter(|folder| {
                !roots.contains(&folder_group(&folder.to_string_lossy(), IGNORE_CASE).0)
            })
            .cloned()
            .collect()
    }

    /// This computer's places: its name and folder.
    pub(super) fn this_computer(&self, cx: &App) -> Vec<(SharedString, PathBuf)> {
        if cfg!(windows) {
            return self
                .places
                .drives
                .iter()
                .map(|root| (root.trim_end_matches('/').to_string().into(), root.into()))
                .collect();
        }
        dirs::home_dir()
            .map(|home| (language::text(cx, "workspace.places.home").into(), home))
            .into_iter()
            .chain([("/".into(), PathBuf::from("/"))])
            .collect()
    }

    /// A project that is a workspace: go there and open one more agent.
    pub(super) fn open_project_agent(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(root) = self.spaces.get(index).map(|space| space.root.clone()) else {
            return;
        };
        self.select_workspace(index, window, cx);
        self.open_tab(PaneKind::Agent, root, None, None, window, cx);
    }

    /// A folder or drive: the explorer opens exactly there.
    pub(super) fn open_place(
        &mut self,
        folder: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_explorer_at(folder.clone(), window, cx);
        if let Some((Overlay::Explorer(view), _)) = &self.overlay {
            view.update(cx, |view, cx| view.browse(folder, window, cx));
        }
    }

    /// The Places section; none while searching, which filters sessions.
    pub(super) fn places_section(&self, cx: &mut Context<Self>) -> Option<Div> {
        if self.searching(cx) {
            return None;
        }
        let text = |key: &'static str, cx: &App| language::text(cx, key);
        let folder_tip = text("workspace.places.open_folder_tip", cx);
        let mut section = v_flex().gap_px().child(
            h_flex()
                .px_2()
                .pt_3()
                .pb_1()
                .child(ui::section_label(text("workspace.places.section", cx))),
        );

        section = section.child(Self::quiet_row(text("workspace.places.projects", cx), 0.));
        let agent_tip = text("workspace.places.open_workspace_tip", cx);
        for (index, space) in self.spaces.iter().enumerate() {
            section = section.child(self.place_row(
                ("places-workspace", index).into(),
                workspace_avatar(&Mark::of(space)).into_any_element(),
                space.name.clone().into(),
                format!("{}\n{agent_tip}", space.root.display()).into(),
                move |this, window, cx| this.open_project_agent(index, window, cx),
                cx,
            ));
        }
        for (ix, folder) in self.recent_projects().into_iter().enumerate() {
            section = section.child(self.folder_place(
                ("places-recent", ix).into(),
                IconName::Folder,
                None,
                folder,
                &folder_tip,
                cx,
            ));
        }

        section = section.child(Self::quiet_row(text("workspace.places.favourites", cx), 0.));
        if self.places.favourites.is_empty() {
            section = section.child(Self::quiet_row(
                text("workspace.places.no_favourites", cx),
                PLACE_INDENT,
            ));
        }
        for (ix, folder) in self.places.favourites.iter().enumerate() {
            section = section.child(self.folder_place(
                ("places-favourite", ix).into(),
                IconName::Star,
                None,
                PathBuf::from(folder),
                &folder_tip,
                cx,
            ));
        }

        section = section.child(Self::quiet_row(
            text("workspace.places.this_computer", cx),
            0.,
        ));
        for (ix, (name, folder)) in self.this_computer(cx).into_iter().enumerate() {
            section = section.child(self.folder_place(
                ("places-computer", ix).into(),
                IconName::HardDrive,
                Some(name),
                folder,
                &folder_tip,
                cx,
            ));
        }
        Some(section)
    }

    /// A folder's row: `name`, else the folder's own name; it opens the
    /// explorer there.
    fn folder_place(
        &self,
        id: ElementId,
        icon: IconName,
        name: Option<SharedString>,
        folder: PathBuf,
        what: &str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let path = folder.to_string_lossy();
        let name = name.unwrap_or_else(|| folder_group(&path, IGNORE_CASE).1.into());
        let tip: SharedString = format!("{path}\n{what}").into();
        let icon = Icon::new(icon).xsmall().text_color(ui::muted());
        self.place_row(
            id,
            icon.into_any_element(),
            name,
            tip,
            move |this, window, cx| this.open_place(folder.clone(), window, cx),
            cx,
        )
    }

    /// A place as a 26 px row: its icon and name (truncated, the full path
    /// in the tooltip).
    fn place_row(
        &self,
        id: ElementId,
        icon: AnyElement,
        name: SharedString,
        tip: SharedString,
        open: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        h_flex()
            .id(id)
            .flex_none()
            .w_full()
            .h(rems(ROW / 16.))
            .pl(rems((6. + PLACE_INDENT) / 16.))
            .pr_2()
            .gap_1p5()
            .rounded_md()
            .cursor_pointer()
            .hover(|d| d.bg(ui::surface_hover()))
            .when(!self.popups_open(), |d| {
                d.tooltip(move |window, cx| Tooltip::new(tip.clone()).build(window, cx))
            })
            .on_click(cx.listener(move |this, _, window, cx| open(this, window, cx)))
            .child(icon)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(rems(ui::SIDEBAR_TEXT_SIZE / 16.))
                    .text_color(ui::muted())
                    .child(name),
            )
    }

    /// The compact rail's one Places entry: the explorer, on this computer.
    pub(super) fn places_rail_button(&self, cx: &mut Context<Self>) -> ActionButton {
        ActionButton::new("compact-places")
            .ghost()
            .xsmall()
            .icon(Icon::new(IconName::HardDrive))
            .tooltip(language::text(cx, "workspace.places.rail_tip"))
            .on_click(cx.listener(|this, _, window, cx| {
                let dir = this.active_cwd(cx);
                this.open_explorer_at(dir, window, cx);
            }))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use gpui_kit::TestAppContext;

    use crate::features::workspace::tab_panel::tests::with_workspace;
    use crate::features::workspace::{Overlay, PaneKind, Space};

    /// A temporary folder, removed when dropped.
    struct Temp(PathBuf);

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> Temp {
        let dir = std::env::temp_dir().join(format!(
            "gs-places-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Temp(dir)
    }

    /// S15: Projects lists the workspaces, then the recent folders no
    /// workspace is open at (however that folder is spelled), most recent
    /// first; This computer lists the drives on Windows, else home and `/`.
    #[gpui::test]
    fn projects_list_recent_folders_without_a_workspace(cx: &mut TestAppContext) {
        let root = temp("projects");
        let (app, x, y) = (root.0.join("app"), root.0.join("x"), root.0.join("y"));
        let spaces = vec![Space::new("app".into(), app.clone())];
        with_workspace(cx, spaces, 0, move |ws, _, cx| {
            let spelled = PathBuf::from(format!("{}{}", app.display(), std::path::MAIN_SEPARATOR));
            ws.recent_folders = vec![x.clone(), spelled, y.clone()];
            assert_eq!(ws.recent_projects(), [x, y]);

            ws.places.drives = vec!["C:/".into(), "D:/".into()];
            let computer: Vec<(String, PathBuf)> = ws
                .this_computer(cx)
                .into_iter()
                .map(|(name, path)| (name.to_string(), path))
                .collect();
            if cfg!(windows) {
                assert_eq!(
                    computer,
                    [
                        ("C:".to_string(), PathBuf::from("C:/")),
                        ("D:".to_string(), PathBuf::from("D:/")),
                    ]
                );
            } else {
                let home = dirs::home_dir().unwrap();
                assert_eq!(
                    computer,
                    [
                        ("Home".to_string(), home),
                        ("/".to_string(), PathBuf::from("/")),
                    ]
                );
            }
        });
    }

    /// S15: a workspace tapped in Places becomes the shown one with one more
    /// agent tab each time; a folder or drive opens the explorer.
    #[gpui::test]
    fn a_workspace_gets_one_more_agent_and_a_folder_opens_the_explorer(cx: &mut TestAppContext) {
        let root = temp("open");
        // Folders that are gone, so no agent starts a backend.
        let spaces = vec![
            Space::new("A".into(), root.0.join("a-gone")),
            Space::new("B".into(), root.0.join("b-gone")),
        ];
        let folder = root.0.clone();
        with_workspace(cx, spaces, 0, move |ws, window, cx| {
            for tabs in 1..=2 {
                ws.open_project_agent(1, window, cx);
                assert_eq!(ws.current, 1);
                assert_eq!(ws.spaces[1].tabs.len(), tabs);
                let pane = ws.focused_pane().unwrap();
                assert_eq!(ws.panes[&pane].item.kind, PaneKind::Agent);
            }
            assert!(ws.spaces[0].tabs.is_empty());

            assert!(ws.overlay.is_none());
            ws.open_place(folder, window, cx);
            assert!(matches!(ws.overlay, Some((Overlay::Explorer(_), _))));
        });
    }
}
