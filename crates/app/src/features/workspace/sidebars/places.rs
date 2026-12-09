//! Places, under the workspaces: where to start without typing a path.
//! Projects (the workspaces, then the recent folders no workspace is open
//! at), Favourites (folders starred in the explorer) and This computer (the
//! drives on Windows; the home folder and `/` elsewhere). A folder or drive
//! opens the explorer there; a workspace goes to it and opens one more
//! agent. The compact rail keeps one button that opens the explorer; with
//! horizontal tabs (no left panel) the workspace switcher lists them.

use super::super::badge::workspace_avatar;
use super::parts::ROW;
use super::*;
use crate::features::palette::{PlaceGroup, PlaceRow};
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

    /// Places in their order: Projects (the workspaces, then the recent
    /// folders no workspace is open at), Favourites, This computer.
    /// A folder's name is its own, a drive's or home's as This computer
    /// gives it.
    pub(in crate::features::workspace) fn place_rows(&self, cx: &App) -> Vec<PlaceRow> {
        let folder = |group, name: Option<String>, folder: PathBuf| PlaceRow {
            group,
            name: name.unwrap_or_else(|| folder_group(&folder.to_string_lossy(), IGNORE_CASE).1),
            folder,
            workspace: None,
        };
        let workspaces = self
            .spaces
            .iter()
            .enumerate()
            .map(|(index, space)| PlaceRow {
                group: PlaceGroup::Projects,
                name: space.name.clone(),
                folder: space.root.clone(),
                workspace: Some(index),
            });
        let recent = self
            .recent_projects()
            .into_iter()
            .map(|path| folder(PlaceGroup::Projects, None, path));
        let favourites = self
            .places
            .favourites
            .iter()
            .map(|path| folder(PlaceGroup::Favourites, None, PathBuf::from(path)));
        let computer = self
            .this_computer(cx)
            .into_iter()
            .map(|(name, path)| folder(PlaceGroup::ThisComputer, Some(name.to_string()), path));
        workspaces
            .chain(recent)
            .chain(favourites)
            .chain(computer)
            .collect()
    }

    /// Places for the title-bar workspace switcher: with horizontal tabs
    /// there is no left panel to show them in.
    pub(in crate::features::workspace) fn switcher_places(&self, cx: &App) -> Vec<PlaceRow> {
        if self.tab_layout == TabLayout::Vertical {
            return Vec::new();
        }
        self.place_rows(cx)
    }

    /// A project that is a workspace: go there and open one more agent.
    pub(in crate::features::workspace) fn open_project_agent(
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
    pub(in crate::features::workspace) fn open_place(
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
        let agent_tip = text("workspace.places.open_workspace_tip", cx);
        let places = self.place_rows(cx);
        let mut section = v_flex().gap_px().child(
            h_flex()
                .px_2()
                .pt_3()
                .pb_1()
                .child(ui::section_label(text("workspace.places.section", cx))),
        );
        for group in PlaceGroup::ALL {
            section = section.child(Self::quiet_row(group.label(cx), 0.));
            let mut listed = places
                .iter()
                .enumerate()
                .filter(|(_, place)| place.group == group)
                .peekable();
            if group == PlaceGroup::Favourites && listed.peek().is_none() {
                section = section.child(Self::quiet_row(
                    text("workspace.places.no_favourites", cx),
                    PLACE_INDENT,
                ));
            }
            for (ix, place) in listed {
                section = section.child(self.place_entry(ix, place, &folder_tip, &agent_tip, cx));
            }
        }
        Some(section)
    }

    /// A place's row: a workspace (its avatar) opens one more agent there,
    /// a folder or drive the explorer.
    fn place_entry(
        &self,
        ix: usize,
        place: &PlaceRow,
        folder_tip: &str,
        agent_tip: &str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let path = place.folder.display();
        let name: SharedString = place.name.clone().into();
        let space = place
            .workspace
            .and_then(|index| Some((index, self.spaces.get(index)?)));
        if let Some((index, space)) = space {
            return self.place_row(
                ("places", ix).into(),
                workspace_avatar(&Mark::of(space)).into_any_element(),
                name,
                format!("{path}\n{agent_tip}").into(),
                move |this, window, cx| this.open_project_agent(index, window, cx),
                cx,
            );
        }
        let folder = place.folder.clone();
        self.place_row(
            ("places", ix).into(),
            Icon::new(place.group.icon())
                .xsmall()
                .text_color(ui::muted())
                .into_any_element(),
            name,
            format!("{path}\n{folder_tip}").into(),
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

    use crate::features::palette::{PaletteAction, PlaceGroup, PlaceRow};
    use crate::features::workspace::tab_panel::tests::with_workspace;
    use crate::features::workspace::{Overlay, PaneKind, Space};
    use crate::features::workspaces::TabLayout;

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

    /// S15: with horizontal tabs (no left panel) the workspace switcher gets
    /// the same places, in the same order: Projects (the workspaces, then
    /// the recent folders no workspace is open at), Favourites, This
    /// computer. With vertical tabs the left panel shows them: none.
    #[gpui::test]
    fn the_switcher_lists_places_only_with_horizontal_tabs(cx: &mut TestAppContext) {
        let root = temp("switcher");
        let (app, x, fav) = (root.0.join("app"), root.0.join("x"), root.0.join("fav"));
        let spaces = vec![Space::new("app".into(), app.clone())];
        with_workspace(cx, spaces, 0, move |ws, _, cx| {
            ws.recent_folders = vec![x.clone(), app.clone()];
            ws.places.favourites = vec![fav.to_string_lossy().into_owned()];
            ws.places.drives = vec!["C:/".into()];
            let place = |group, name: &str, folder: &std::path::Path, workspace| PlaceRow {
                group,
                name: name.into(),
                folder: folder.to_path_buf(),
                workspace,
            };
            let mut expected = vec![
                place(PlaceGroup::Projects, "app", &app, Some(0)),
                place(PlaceGroup::Projects, "x", &x, None),
                place(PlaceGroup::Favourites, "fav", &fav, None),
            ];
            expected.extend(
                ws.this_computer(cx)
                    .into_iter()
                    .map(|(name, folder)| place(PlaceGroup::ThisComputer, &name, &folder, None)),
            );
            assert_eq!(ws.tab_layout, TabLayout::Horizontal);
            assert_eq!(ws.switcher_places(cx), expected);

            ws.tab_layout = TabLayout::Vertical;
            assert_eq!(ws.switcher_places(cx), []);
        });
    }

    /// S15: the switcher's places act as the left panel's: a workspace gets
    /// one more agent, a folder or drive opens the explorer there.
    #[gpui::test]
    fn the_switchers_places_act_as_the_left_panels(cx: &mut TestAppContext) {
        let root = temp("switcher-open");
        let spaces = vec![
            Space::new("A".into(), root.0.join("a-gone")),
            Space::new("B".into(), root.0.join("b-gone")),
        ];
        let folder = root.0.clone();
        with_workspace(cx, spaces, 0, move |ws, window, cx| {
            ws.run_palette_action(PaletteAction::OpenProjectAgent(1), window, cx);
            assert_eq!(ws.current, 1);
            assert_eq!(ws.spaces[1].tabs.len(), 1);
            let pane = ws.focused_pane().unwrap();
            assert_eq!(ws.panes[&pane].item.kind, PaneKind::Agent);

            assert!(ws.overlay.is_none());
            ws.run_palette_action(PaletteAction::OpenPlace(folder), window, cx);
            assert!(matches!(ws.overlay, Some((Overlay::Explorer(_), _))));
        });
    }
}
