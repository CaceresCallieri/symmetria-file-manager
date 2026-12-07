import type { Bookmark } from "@symmetria/fm-core/bookmarks";
import type { Bridge, ExternalOpen } from "@symmetria/fm-core/bridge";
import type { CascadeMode } from "@symmetria/fm-core/keys/cascade";
import type { KeyContext, ViewKind } from "@symmetria/fm-core/keys/types";
import { entryAt, isDirectoryEntry, joinPath, parentOf } from "@symmetria/fm-core/pane";
import {
  homeFromSearch,
  type PickerWindowRequest,
  pickerFromSearch,
} from "@symmetria/fm-core/windowUrl";
import { FinderOverlay } from "@symmetria/fm-search/ui";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { ActionMenu } from "./actionMenu/ActionMenu.tsx";
import { FileActivity } from "./actionMenu/FileActivity.tsx";
import { menuTarget } from "./actionMenu/target.ts";
import { useActionMenu } from "./actionMenu/useActionMenu.ts";
import { createFileManagerIo, defaultFileManagerIo } from "./bridge.ts";
import { AtmosphereHeader, AtmosphereRail } from "./components/AtmosphereChrome.tsx";
import { BrowsingView } from "./components/BrowsingView.tsx";
import { ClipboardIndicators } from "./components/ClipboardIndicator.tsx";
import { FinderPreview } from "./components/FinderPreview.tsx";
import { HelpOverlay } from "./components/HelpOverlay.tsx";
import { OpsModals } from "./components/modals/OpsModals.tsx";
import type { PreviewPaneProps } from "./components/preview/PreviewPane.tsx";
import { type ReaderDescription, ReaderOverlay } from "./components/ReaderOverlay.tsx";
import { DEFAULT_ROW_HEIGHT, RowHeightContext } from "./components/rowHeight.ts";
import type { SearchFieldProps } from "./components/SearchField.tsx";
import { type BarMode, type RenderMode, StatusBar } from "./components/StatusBar.tsx";
import { TabBar } from "./components/TabBar.tsx";
import type { TransientLineProps } from "./components/transientLine.tsx";
import { WhichKeyOverlay } from "./components/WhichKeyOverlay.tsx";
import { ZoxidePopup } from "./components/ZoxidePopup.tsx";
import { cursorPathOf } from "./cursorPath.ts";
import { type PressKey, useKeyDispatch } from "./hooks/useKeyDispatch.ts";
import { FileManagerIoContext } from "./IoContext.tsx";
import { OverviewLayer } from "./overview/Overview.tsx";
import { useOverviewMode } from "./overview/useOverviewMode.ts";
import type { TabsState } from "./state/tabs.ts";
import { treeDirectoryError, treeSummary } from "./tree/TreeSummary.tsx";
import { treeKeyContext, useTreeMode } from "./tree/useTreeMode.ts";
import { useBookmarks } from "./useBookmarks.ts";
import { useExternalOpen } from "./useExternalOpen.ts";
import { type FileOps, useFileOps } from "./useFileOps.ts";
import { type FlashHost, type PreviewedDirectory, useFlash } from "./useFlash.ts";
import { type KeyWiring, useKeyActions } from "./useKeyActions.ts";
import { type Picker, usePicker } from "./usePicker.ts";
import { type Preview, usePreviewPane } from "./usePreview.ts";
import { type Search, useSearch } from "./useSearch.ts";
import { type Tabs, useTabs } from "./useTabs.ts";

/**
 * Where a window opens when nothing says otherwise.
 *
 * The home directory, read from the location hash so the main process can open
 * a window elsewhere without a second channel. Falling back to `/` rather than
 * throwing keeps a window with a malformed hash usable.
 */
function initialPath(override?: string): string {
  const requested = override ?? decodeURIComponent(window.location.hash.replace(/^#/, ""));
  return requested.startsWith("/") ? requested : "/";
}

/**
 * Where the tilde goes.
 *
 * Read through `homeFromSearch`, which the MAIN process's URL builder is the
 * other half of — see that module for why the query and the fragment are two
 * different facts. A new IPC channel was the alternative and is more privileged
 * surface for one constant; reading it from the `h` bookmark was the other, and
 * the user can unbind `h`.
 */
function homePath(override?: string): string {
  return override ?? homeFromSearch(window.location.search);
}

/**
 * The MIME type of the image under the cursor, or null.
 *
 * Only when the preview describes THIS entry. It is debounced by 150 ms so a
 * fast j/k does not describe every row it passes over — which means that just
 * after a cursor move the route still describes the previous entry, and copying
 * the image the cursor has just left is exactly the kind of wrong that looks
 * right.
 */
function cursorImageMimeOf(preview: Preview, cursorPath: string | null): string | null {
  if (preview.path !== cursorPath) return null;
  return preview.route.kind === "image" ? preview.route.mime : null;
}

/**
 * Which view the preview is showing, or null when this file has no second one.
 *
 * Guarded on the described path for the same reason the image chord above is:
 * the preview is debounced by 150 ms, so just after a cursor move the route
 * still describes the previous entry — and an indicator that lags the cursor by
 * a beat is worse than none, because it says something definite and wrong.
 */
function renderModeOf(
  preview: Preview,
  cursorPath: string | null,
  renderDocuments: boolean,
): RenderMode | null {
  if (preview.path !== cursorPath || preview.renderAs === null) return null;
  return renderDocuments ? "rendered" : "source";
}

/**
 * The search field's props, or null when no search is open.
 *
 * A module-level function for the same reason `cursorImageMimeOf` and
 * `renderModeOf` above are: `App` is scored as one function and every
 * conditional inside its JSX counts against the same bound.
 */
function searchChromeOf(search: Search): SearchFieldProps | null {
  if (!search.active) return null;
  return {
    query: search.query,
    matchCount: search.matchCount,
    onChange: search.setQuery,
    onConfirm: search.confirm,
    onCancel: search.cancel,
  };
}

/**
 * A failure, a running transfer, or what just happened — whichever there is.
 *
 * The precedence between them belongs to `transientLine`; this only decides
 * which message there is to show, since two sources can offer one.
 */
function transientOf(
  tabs: Tabs,
  ops: FileOps,
  modes: KeyWiring["modes"],
  treeRoot: string | null,
): TransientLineProps {
  return {
    error: treeDirectoryError(treeRoot, tabs.error),
    message: ops.message ?? modes.message,
    progress: ops.progress,
    onCancelTransfer: ops.cancelRunningTransfer,
  };
}

/**
 * The previewed directory a flash session may label, or null.
 *
 * Guarded on the described path for the same reason the two functions above
 * are: the preview is debounced by 150 ms, so just after a cursor move the
 * route still describes the PREVIOUS entry — and a label that navigates
 * somewhere the cursor has already left is the worst kind of wrong, because
 * it does something rather than nothing.
 */
function previewDirectoryOf(
  preview: Preview,
  cursorPath: string | null,
): PreviewedDirectory | null {
  if (preview.path === null || preview.path !== cursorPath) return null;
  if (preview.route.kind !== "directory") return null;
  return { path: preview.path, entries: preview.route.entries };
}

/**
 * What a flash session sees: three columns and two ways to move.
 *
 * A plain function rather than a hook, and it is rebuilt on every render on
 * purpose — `useFlash` keys its own memos on the LISTINGS rather than on this
 * object, so a fresh wrapper costs nothing and there is no dependency array
 * here to fall out of step.
 */
function flashHostFor(tabs: Tabs, preview: Preview, cursorPath: string | null): FlashHost {
  return {
    entries: tabs.pane.entries,
    cursorIndex: tabs.pane.cursorIndex,
    path: tabs.pane.path,
    parentEntries: tabs.parentEntries,
    parentPath: parentOf(tabs.pane.path),
    previewDirectory: previewDirectoryOf(preview, cursorPath),
    moveTo: tabs.moveTo,
    navigateTo: tabs.navigateTo,
  };
}

export interface AppProps {
  /** Opt-in menu for hosts that expose local filesystem operations. */
  readonly actionMenu?: boolean;
  readonly initialTabs?: TabsState;
  readonly initialExternalOpen?: ExternalOpen | null;
  readonly onTabsChange?: (tabs: TabsState) => void;
  readonly initialView?: ViewKind;
  readonly onViewChange?: (view: ViewKind) => void;
  readonly readOnly?: boolean;
  readonly onChooseMachine?: () => void;
  readonly chromeExtras?: { readonly railFooter: ReactNode };
  readonly bridge?: Bridge;
  readonly onOpenFile?: (path: string) => void;
  /** Overridden by tests, which must not depend on the real location. */
  readonly startPath?: string;
  /** Overridden by tests, for the same reason. */
  readonly homePath?: string;
  /**
   * The dialog this window was opened for, when it is one.
   *
   * Read from the window URL in normal use — the renderer needs it at FIRST
   * render, because a window that painted as a browse view and then became a
   * dialog would flicker. Overridden by tests for the same reason the two above
   * are: a test must not depend on the real location.
   */
  readonly picker?: PickerWindowRequest;
  /**
   * Atmosphere: the standalone's window chrome — header, rail,
   * preview beside the tree. Absent means today's layout, which is what the
   * Mesura Code layer gets. See docs/design/atmosphere-design-system.md.
   */
  readonly chrome?: "atmosphere";
  /**
   * The height of one list row, in pixels. The host owns it because its
   * stylesheet draws the rows: this figure and that sheet's `--row-height`
   * must agree, or rows drift from where the virtualisers place them. Absent
   * means `DEFAULT_ROW_HEIGHT`, which `tokens.css` and Mesura Code draw.
   */
  readonly rowHeight?: number;
}

/** The dialog request this window carries, or null for the browse window. */
function pickerRequest(override?: PickerWindowRequest): PickerWindowRequest | null {
  return override ?? pickerFromSearch(window.location.search);
}

/**
 * What the dispatch cascade needs to know about modes.
 *
 * Lifted out of `App` because the complexity gate scores a component as one
 * function and this object is most of its branching — `App` reached a cognitive
 * 16 against a bound of 15 the moment the picker was wired in. The same
 * pressure produced `useExternalOpen` and `usePicker`; naming a thing is
 * cheaper than arguing with the measurement.
 */
function cascadeModeFor(
  modes: KeyWiring["modes"],
  opsModalKind: string,
  searchActive: boolean,
  flashActive: boolean,
): CascadeMode {
  return {
    // One gate for every dialog: the help sheet and the operation dialogs
    // share it, so two can never be open at once. The zoxide list joins the
    // same gate — it is a dialog with a text field, and two of those open at
    // once would each think the keyboard was theirs.
    modalOpen:
      modes.helpOpen ||
      modes.zoxideOpen ||
      modes.finderOpen ||
      modes.readerOpen ||
      opsModalKind !== "none",
    bookmarkSubMode: modes.bookmarkSubMode,
    chordPrefix: modes.chordPrefix,
    // Flash jump is a text-input mode with no input to focus: it reads the raw
    // key stream, so saying so here is the ONLY thing that stops `j` from
    // moving the cursor while a session is narrowing.
    flashActive,
    // The seam the cascade documented and nothing used until now. The field is
    // a real `<input>`, so `useKeyDispatch` would report this anyway from the
    // event target — stating it here as well means a key that arrives while the
    // field is open but not yet focused is still not the dispatcher's.
    textInputFocused: searchActive,
  };
}

/**
 * A double click: move the cursor to what was clicked, then act on it.
 *
 * The order is load-bearing. Acting first would enter or open whatever the
 * cursor happened to be sitting on, which is almost never the row under the
 * pointer. `entryAt` asks about the clicked index rather than the cursor for
 * the same reason.
 *
 * The enter-or-open decision calls `isDirectoryEntry`, which is the same
 * function `useKeyActions` calls for the Enter key. Not the same SHAPE of
 * test — the same function, because two copies would eventually disagree
 * about a symlinked directory, which the scan reports as `directory`
 * precisely so it can be entered.
 */
function activateAt(tabs: Tabs, ops: FileOps, picker: Picker, index: number): void {
  tabs.moveTo(index);
  if (isDirectoryEntry(entryAt(tabs.pane, index))) tabs.enter();
  else if (picker.state.active) picker.confirmAt(index);
  else ops.openAt(index);
}

/**
 * The overlays that sit above the panel and take the keyboard.
 *
 * A component rather than two conditionals inside `App`, for the reason the
 * gate keeps making: a component is measured as one function, and `App` reached
 * a cognitive 16 against a bound of 15 the moment the picker was wired in.
 *
 * The four — the reader, the finder, the help sheet and the picker's own — are
 * all behind the one `modalOpen` gate, so at most one is ever open. The reader
 * is tested first because it is the only one that can be open while an
 * operation dialog arrives asynchronously behind it.
 */
function Overlays({
  modes,
  context,
  bookmarks,
  directory,
  renderDocuments,
  pane,
  description,
  onNavigate,
  onReveal,
}: {
  readonly modes: KeyWiring["modes"];
  readonly context: KeyContext;
  readonly bookmarks: ReadonlyMap<string, Bookmark>;
  /** The tree the finder searches: whatever the active pane is showing. */
  readonly directory: string;
  /** Passed through to the finder's preview, as the pane's own preview gets it. */
  readonly renderDocuments: boolean;
  readonly pane: PreviewPaneProps | null;
  /** What the reader's header names. Beside the pane, never inside it. */
  readonly description: ReaderDescription | null;
  onNavigate(path: string): void;
  onReveal(path: string): void;
}) {
  if (modes.readerOpen) {
    return <ReaderOverlay pane={pane} description={description} onClose={modes.closeReader} />;
  }
  if (modes.finderOpen) {
    return (
      <FinderOverlay
        directory={directory}
        renderPreview={(path) => <FinderPreview path={path} renderDocuments={renderDocuments} />}
        onChoose={(path, isDir) => {
          modes.closeFinder();
          // A directory is ENTERED and a file is REVEALED. The overlay reports
          // which it handed back rather than leaving the caller to read the
          // engine's trailing separator, which is a convention a caller can get
          // wrong exactly once.
          if (isDir) onNavigate(path);
          else onReveal(path);
        }}
        onClose={modes.closeFinder}
      />
    );
  }
  if (modes.zoxideOpen) {
    return (
      <ZoxidePopup
        onChoose={(path) => {
          modes.closeZoxide();
          onNavigate(path);
        }}
        onClose={modes.closeZoxide}
      />
    );
  }
  if (modes.helpOpen) {
    return <HelpOverlay context={context} bookmarks={bookmarks} onClose={modes.closeHelp} />;
  }
  return null;
}

export function App(props: AppProps = {}) {
  const io = useMemo(
    () => (props.bridge === undefined ? defaultFileManagerIo : createFileManagerIo(props.bridge)),
    [props.bridge],
  );
  return (
    <FileManagerIoContext value={io}>
      <FileManagerPanel {...props} />
    </FileManagerIoContext>
  );
}

function FileManagerPanel(props: AppProps) {
  const tabs = useTabs(initialPath(props.startPath), props.initialTabs);

  const home = homePath(props.homePath);
  const { tree, overview } = useProjectViews(tabs);
  // Memoised because `pickerFromSearch` PARSES the URL: a fresh object each
  // render would defeat every memo inside `usePicker`, and through it the whole
  // key action table. The URL cannot change for this window's lifetime.
  const request = useMemo(() => pickerRequest(props.picker), [props.picker]);
  const picker = usePicker(request, tabs, home);
  const ops = useFileOps(tabs, tree.key);
  const search = useSearch({
    entries: tabs.pane.entries,
    cursorIndex: tabs.pane.cursorIndex,
    path: tabs.pane.path,
    moveTo: tabs.moveTo,
  });
  const bookmarks = useBookmarks();

  // The preview is resolved BEFORE the key actions, not after, because one of
  // those actions needs its answer: the copy chord's image row asks whether the
  // cursor is on an image, and only the preview knows. Its input is the cursor
  // path, which comes straight from the pane — so there is no cycle, only an
  // order.
  const cursorPath = cursorPathOf(tabs.pane);
  const atmosphere = props.chrome === "atmosphere";
  const previewing = usePreviewPane(
    previewPathFor(atmosphere, tree, cursorPath),
    tabs.renderDocuments,
  );
  // After the preview, because a session may label the directory it shows.
  const millerFlash = useFlash(flashHostFor(tabs, previewing.preview, cursorPath));

  const { actions, modes, state } = useKeyActions(
    tabs,
    ops,
    search,
    bookmarks,
    home,
    cursorImageMimeOf(previewing.preview, cursorPath),
    picker,
    previewing.toggleAudio,
    millerFlash.start,
  );

  const baseContext = browsingContext(
    picker.state.active,
    search,
    modes,
    tree,
    overview,
    state,
    actions,
    ops,
  );
  const context = machineContext(baseContext, props, actions.expandPreview);
  useBrowsingModeTransitions(tree, context.view, modes.reset, search.cancel, millerFlash.clear);

  const flash = browsingFlash(context, tree, overview, millerFlash);
  useExternalMachineNavigation(
    tabs,
    search,
    modes,
    millerFlash,
    tree,
    overview,
    props.initialExternalOpen,
  );
  const previewPanes = previewPanesFor(
    modes.readerOpen,
    previewPathFor(atmosphere, tree, cursorPath),
    previewing.pane,
  );
  const mode = useMemo<CascadeMode>(
    () => cascadeModeFor(modes, ops.modal.kind, search.active, flash.active),
    [modes, ops.modal.kind, search.active, flash.active],
  );

  const { menu, press, menuContext } = usePanelKeyDispatch(
    props,
    tabs,
    tree,
    overview.model,
    ops,
    mode,
    context,
    flash.onKey,
  );

  const { rowHeight = DEFAULT_ROW_HEIGHT } = props;
  const onOpenFile = fileOpenFor(props, ops, context);
  useMachineStateReporting(props, tabs.snapshot, context.view, press, tree.close);
  const chrome = atmosphereChromeFor(atmosphere, {
    extras: props.chromeExtras,
    tabs,
    context,
    press,
    tree,
    overview,
    home,
    bookmarks: bookmarks.byLetter,
    pathEntry: picker.pathEntry,
  });

  /**
   * A click in the parent column: go to that sibling directory.
   *
   * Reached by name rather than by index, because the parent column's own
   * cursor is derived from a name lookup too — see `MillerColumns` — and the
   * two would have to be kept in step if either used an index.
   */
  const leaveTo = (name: string) => tabs.navigate(joinPath(parentOf(tabs.pane.path), name));

  return (
    <RowHeightContext value={rowHeight}>
      <ClipboardIndicators clipboard={ops.clipboard}>
        <AtmosphereWindow header={chrome.header} rail={chrome.rail}>
          {/* A named helper for a two-term boolean: it keeps `App` under the
        cognitive-complexity bound the health gate enforces. Do not inline it. */}
          <main
            className={chrome.appClass}
            inert={columnsAreInert(overview.root, modes.readerOpen)}
          >
            <TabBar
              visible={chrome.classicTabs}
              views={tabs.views}
              activeIndex={tabs.activeIndex}
              onActivate={tabs.activate}
              onClose={tabs.close}
            />
            <BrowsingView
              pathEntry={picker.pathEntry}
              chrome={props.chrome}
              tabs={tabs}
              tree={tree}
              model={overview.treeModel}
              onOpen={onOpenFile}
              matches={search.matches}
              preview={previewPanes.column}
              flashLabels={millerFlash.labels}
              flashActive={millerFlash.active}
              onVisibleRange={millerFlash.reportVisibleRange}
              onActivate={pointerActivationFor(tabs, ops, picker, context)}
              onLeaveTo={leaveTo}
            />
            <WhichKeyOverlay
              prefix={modes.chordPrefix}
              cursorIsImage={cursorIsImageIn(context)}
              bookmarks={browsingBookmarks(context, bookmarks.byLetter)}
            />
            {/* One bar, and nothing above it that comes and goes. The search field
          and the transient line were rows of their own here, so opening a
          search pushed the columns down and a copy starting pushed them up.
          Both now live inside the bar, which has a fixed height. */}
            <StatusBar
              summary={treeSummary(
                tree.root,
                overview.model,
                tabs.showHidden,
                context.state.selectedCount,
              )}
              picker={picker.chrome}
              entryCount={tabs.pane.entries.length}
              selectedCount={context.state.selectedCount}
              sort={tabs.sort}
              reverse={tabs.reverse}
              showHidden={tabs.showHidden}
              renderMode={renderModeOf(previewing.preview, cursorPath, tabs.renderDocuments)}
              search={searchChromeOf(search)}
              flash={flash.chrome}
              transient={transientOf(tabs, ops, modes, tree.root)}
              mode={barModeOf(context, flash.active)}
              activity={<FileActivity archive={menu.desktop.archive} opening={ops.opening} />}
            />
            <OpsModals
              modal={ops.modal}
              onCancel={ops.closeModal}
              onConfirmDelete={ops.confirmDelete}
              onConfirmRename={ops.confirmRename}
              onConfirmCreate={ops.confirmCreate}
              onConfirmOverwrite={ops.confirmOverwrite}
            />
          </main>
        </AtmosphereWindow>
        <ActionMenu menu={menu} />
        <OverviewLayer
          root={overview.root}
          model={overview.model}
          onClose={overview.close}
          port={overview.port}
          minimapVisible={overview.minimapVisible}
          onToggleMinimap={overview.toggleMinimap}
        />
        <Overlays
          modes={modes}
          context={menuContext}
          bookmarks={browsingBookmarks(context, bookmarks.byLetter)}
          directory={tabs.pane.path}
          renderDocuments={tabs.renderDocuments}
          pane={previewPanes.reader}
          description={previewing.preview.description}
          onNavigate={tabs.navigate}
          onReveal={tabs.reveal}
        />
      </ClipboardIndicators>
    </RowHeightContext>
  );
}

/**
 * Atmosphere: what the preview describes. In tree mode the
 * standalone shows a preview beside the tree, so it follows the tree's cursor;
 * everywhere else it follows the Miller cursor, as before.
 */
function previewPathFor(
  atmosphere: boolean,
  tree: ReturnType<typeof useTreeMode>,
  cursorPath: string | null,
): string | null {
  if (!atmosphere || tree.root === null) return cursorPath;
  return tree.entry?.path ?? null;
}

/** Whether the cursor rests on an image, for the copy chord's image row. */
function cursorIsImageIn(context: KeyContext): boolean {
  return context.state.cursorEntry?.isImage === true;
}

/**
 * The status bar's mode pill, from the ACTIVE view's state: the tree replaces
 * `searchActive` and `selectedCount` with its own, and `flashActive` follows
 * whichever view is showing. The overview keeps its search inside its own
 * component, so there the pill names the overview rather than guess.
 */
function barModeOf(context: KeyContext, flashActive: boolean): BarMode {
  if (flashActive) return "flash";
  if (context.view === "overview") return "overview";
  if (context.state.searchActive) return "search";
  return context.state.selectedCount > 0 ? "select" : "normal";
}

/**
 * Atmosphere: a breadcrumb or rail click. It lands in Columns at that path.
 *
 * The tree and the overview are closed first. Navigating the tab under an open
 * tree changed the header's breadcrumb and the disk meter while the tree stayed
 * rooted where it was, so the window showed two different places.
 */
function navigateFromChrome(
  path: string,
  tabs: Tabs,
  tree: ReturnType<typeof useTreeMode>,
  overview: ReturnType<typeof useOverviewMode>,
) {
  overview.close();
  tree.close();
  tabs.navigate(path);
}

interface AtmosphereChromeSources {
  readonly extras: AppProps["chromeExtras"];
  readonly tabs: Tabs;
  readonly context: KeyContext;
  readonly press: PressKey;
  readonly tree: ReturnType<typeof useTreeMode>;
  readonly overview: ReturnType<typeof useOverviewMode>;
  readonly home: string;
  readonly bookmarks: ReadonlyMap<string, Bookmark>;
  readonly pathEntry: ReturnType<typeof usePicker>["pathEntry"];
}

/**
 * Atmosphere: everything the host profile changes in `App`, decided in one
 * place. Outside `App` so its branches do not count against the
 * cognitive-complexity bound the health gate enforces on `App`, which also
 * counts hooks: that is why the view switch's hook lives in the header.
 */
function atmosphereChromeFor(enabled: boolean, sources: AtmosphereChromeSources) {
  const { tabs, context, press, tree, overview, home, bookmarks, extras, pathEntry } = sources;
  const navigate = (path: string) => navigateFromChrome(path, tabs, tree, overview);
  if (!enabled) {
    return {
      header: null,
      rail: null,
      appClass: "app",
      classicTabs: tabs.showBar,
    };
  }
  return {
    header: (
      <AtmosphereHeader
        pathEntry={pathEntry}
        views={tabs.views}
        activeTab={tabs.activeIndex}
        onActivateTab={tabs.activate}
        onCloseTab={tabs.close}
        path={tabs.pane.path}
        onNavigate={navigate}
        view={context.view}
        press={press}
        onCloseTree={tree.close}
      />
    ),
    rail: (
      <AtmosphereRail
        footer={extras?.railFooter}
        home={home}
        path={tabs.pane.path}
        bookmarks={bookmarks}
        onNavigate={navigate}
      />
    ),
    appClass: "app app--atmosphere",
    classicTabs: false,
  };
}

/**
 * Atmosphere: the header and the rail sit OUTSIDE `main`, because `main` turns
 * inert while the overview is open, and the view switch and the rail must stay
 * clickable over it. The rail was inside `main` once, and with the overview
 * open its buttons could not be clicked at all.
 */
function AtmosphereWindow({
  header,
  rail,
  children,
}: {
  readonly header: ReactNode;
  readonly rail: ReactNode;
  readonly children: ReactNode;
}) {
  if (header === null) return <>{children}</>;
  return (
    <div className="atmo-window">
      {header}
      <div className="atmo-body">
        {rail}
        {children}
      </div>
    </div>
  );
}

/** The reader and overview each own pointer interaction while visible. */
function columnsAreInert(overviewRoot: string | null, readerOpen: boolean): boolean {
  return overviewRoot !== null || readerOpen;
}

function actionsBlocked(mode: CascadeMode, context: KeyContext): boolean {
  return [
    mode.modalOpen,
    mode.flashActive,
    mode.textInputFocused,
    context.state.searchActive,
    Boolean(mode.chordPrefix),
    mode.bookmarkSubMode !== null,
    context.state.picker.active,
    context.state.readOnly,
    context.view === "overview",
  ].some(Boolean);
}

/** Only one surface mounts a preview; the reader never shows a stale path. */
function previewPanesFor(readerOpen: boolean, cursorPath: string | null, pane: PreviewPaneProps) {
  return {
    column: readerOpen ? null : pane,
    reader: pane.path === cursorPath ? pane : null,
  };
}

function useBrowsingTransitions(id: string, ...reset: (() => void)[]) {
  const latest = useRef(reset);
  latest.current = reset;
  const previous = useRef(id);
  useEffect(() => {
    if (previous.current === id) return;
    previous.current = id;
    for (const clear of latest.current) clear();
  }, [id]);
}

function browsingBookmarks(context: KeyContext, bookmarks: ReadonlyMap<string, Bookmark>) {
  return context.view === "tree" ? new Map<string, Bookmark>() : bookmarks;
}

function browsingContext(
  pickerActive: boolean,
  search: Search,
  modes: KeyWiring["modes"],
  tree: ReturnType<typeof useTreeMode>,
  overview: ReturnType<typeof useOverviewMode>,
  state: KeyContext["state"],
  actions: KeyContext["actions"],
  ops: FileOps,
) {
  const toggleView = () => {
    if (pickerActive) return;
    search.cancel();
    modes.reset();
    tree.cancel();
    // Ctrl+E is an idempotent open. Toggling here broke the existing entry guard.
    // Escape and the Miller control close tree mode.
    tree.open();
  };
  const base: KeyContext = {
    view: overview.view,
    state,
    actions: { ...actions, toggleViewMode: toggleView },
    overview: {
      ...overview,
      toggle: () => {
        tree.cancel();
        overview.toggle();
      },
    },
  };
  return treeKeyContext(base, tree, overview.model, ops);
}

function useProjectViews(tabs: Tabs) {
  const activeTree = useRef<{ isTree: boolean; refresh: (() => void) | undefined }>({
    isTree: false,
    refresh: undefined,
  });
  const tree = useTreeMode(tabs, activeTree);
  const overview = useOverviewMode(
    tabs.pane.path,
    tabs.showHidden,
    tabs.openAt,
    tabs.reveal,
    tabs.navigate,
    tree.root,
    { tab: tree.id, reveal: tree.reveal, exit: tree.close },
  );
  useLayoutEffect(() => {
    activeTree.current = {
      isTree: tree.root !== null && overview.root === null,
      refresh: overview.treeModel.refresh,
    };
  }, [tree.root, overview.root, overview.treeModel.refresh]);
  return { tree, overview };
}

function browsingFlash(
  context: KeyContext,
  tree: ReturnType<typeof useTreeMode>,
  overview: ReturnType<typeof useOverviewMode>,
  miller: ReturnType<typeof useFlash>,
) {
  if (context.view === "tree")
    return { active: tree.flashActive, onKey: tree.onFlashKey, chrome: null };
  if (context.view === "overview")
    return { active: overview.flashActive, onKey: overview.onFlashKey, chrome: null };
  return miller;
}

function useInitialMachineView(view: ViewKind | undefined, press: PressKey, closeTree: () => void) {
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (view === "tree") press({ key: "e", ctrl: true, shift: false, alt: false, meta: false });
    if (view === "overview") {
      closeTree();
      press({ key: "o", ctrl: true, shift: false, alt: false, meta: false });
    }
  }, [view, press, closeTree]);
}

function machineActions(
  context: KeyContext,
  props: AppProps,
  expandPreview: () => void,
): KeyContext["actions"] {
  const activate = () => {
    if (props.readOnly && context.state.cursorEntry?.isDirectory === false) expandPreview();
    else context.actions.activate();
  };
  return {
    ...context.actions,
    activate,
    enterDirectory: activate,
    openMachines: props.onChooseMachine,
  };
}

function machineContext(
  context: KeyContext,
  props: AppProps,
  expandPreview: () => void,
): KeyContext {
  return {
    ...context,
    state: { ...context.state, readOnly: props.readOnly ?? false },
    actions: machineActions(context, props, expandPreview),
  };
}
function useMachineStateReporting(
  props: AppProps,
  tabs: TabsState,
  view: ViewKind,
  press: PressKey,
  closeTree: () => void,
): void {
  useInitialMachineView(props.initialView, press, closeTree);
  useEffect(() => {
    props.onTabsChange?.(tabs);
  }, [props.onTabsChange, tabs]);
  useEffect(() => {
    props.onViewChange?.(view);
  }, [props.onViewChange, view]);
}

function fileOpenFor(props: AppProps, ops: FileOps, context: KeyContext): (path: string) => void {
  if (props.readOnly) return () => context.actions.expandPreview();
  return props.onOpenFile ?? ops.openAbsolute;
}
function pointerActivationFor(
  tabs: Tabs,
  ops: FileOps,
  picker: Picker,
  context: KeyContext,
): (index: number) => void {
  return (index) => {
    const entry = entryAt(tabs.pane, index);
    if (context.state.readOnly && entry?.kind === "file") {
      tabs.moveTo(index);
      context.actions.expandPreview();
    } else activateAt(tabs, ops, picker, index);
  };
}

function useExternalMachineNavigation(
  tabs: Tabs,
  search: Search,
  modes: KeyWiring["modes"],
  millerFlash: ReturnType<typeof useFlash>,
  tree: ReturnType<typeof useTreeMode>,
  overview: ReturnType<typeof useOverviewMode>,
  initialRequest?: ExternalOpen | null,
): void {
  useExternalOpen(
    {
      openAt: (path) => {
        search.cancel();
        modes.reset();
        millerFlash.clear();
        overview.close();
        tree.external(path);
      },
      reveal: tabs.reveal,
      activePath: tabs.pane.path,
      showHidden: tabs.showHidden,
      ready: tabs.listingReady,
      toggleHidden: tabs.toggleHidden,
    },
    initialRequest,
  );
}

function useBrowsingModeTransitions(
  tree: ReturnType<typeof useTreeMode>,
  view: ViewKind,
  reset: () => void,
  cancelSearch: () => void,
  clearFlash: () => void,
): void {
  useBrowsingTransitions(tree.id, reset, cancelSearch, tree.cancel, clearFlash);
  useBrowsingTransitions(view, clearFlash);
}

function actionMenuContext(
  context: KeyContext,
  enabled: boolean | undefined,
  open: () => void,
): KeyContext {
  return { ...context, actions: { ...context.actions, openActions: enabled ? open : undefined } };
}
function actionMenuMode(mode: CascadeMode, menu: ReturnType<typeof useActionMenu>): CascadeMode {
  return {
    ...mode,
    modalOpen: mode.modalOpen || menu.snapshot !== null || menu.desktop.dialog !== null,
  };
}
function usePanelActionMenu(
  props: AppProps,
  tabs: Tabs,
  tree: ReturnType<typeof useTreeMode>,
  model: ReturnType<typeof useOverviewMode>["model"],
  ops: FileOps,
  mode: CascadeMode,
  context: KeyContext,
) {
  return useActionMenu({
    enabled: props.actionMenu === true,
    blocked: actionsBlocked(mode, context),
    captureTarget: (clicked) => {
      const source = tree.root === null ? ops.captureTarget() : tree.operationTarget(model);
      if (!source) return null;
      return menuTarget(
        source,
        clicked,
        (path) => {
          const entries =
            tree.root === null ? tabs.pane.entries : model.folders.get(parentOf(path))?.entries;
          return entries?.find((entry) => entry.name === path.slice(path.lastIndexOf("/") + 1));
        },
        tree.root !== null,
      );
    },
    ops,
    openPath: (target) => {
      const path = target.paths[0];
      if (!path) return;
      if (tree.root !== null) tree.activatePath(path);
      else if (target.cursor?.isDirectory) tabs.navigate(path);
      else fileOpenFor(props, ops, context)(path);
    },
  });
}

function usePanelKeyDispatch(
  props: AppProps,
  tabs: Tabs,
  tree: ReturnType<typeof useTreeMode>,
  model: ReturnType<typeof useOverviewMode>["model"],
  ops: FileOps,
  mode: CascadeMode,
  context: KeyContext,
  onFlashKey: (event: KeyboardEvent) => boolean,
) {
  const menu = usePanelActionMenu(props, tabs, tree, model, ops, mode, context);
  const menuContext = actionMenuContext(context, props.actionMenu, menu.open);
  const press = useKeyDispatch({
    mode: actionMenuMode(mode, menu),
    context: menuContext,
    onActionMenuKey: menu.onKey,
    onFlashKey,
  });
  return { menu, press, menuContext };
}
