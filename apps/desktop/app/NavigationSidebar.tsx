import { useCallback, useRef, useState, type MouseEvent, type Ref } from "react";
import {
  Activity,
  ChevronDown,
  CircleAlert,
  FolderGit2,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plug,
  RefreshCw,
  SquarePen,
  Trash2,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import {
  viberGreeting,
  type AgentProfile,
  type ViberMessagePreview,
} from "../../core/vibers/contracts";
import type { TeamSummary } from "../../core/teams/contracts";
import { TeamAvatar } from "../features/teams/TeamAvatar";
import { teamMessagePreview } from "../features/teams/team-utils";
import { ViberProfileAvatar } from "../features/vibers/appearance/ViberAvatar";
import { VibestarLogo } from "../features/vibers/appearance/VibestarLogo";
import type { Snapshot, WorkspaceTool } from "../lib/types";

type MemoryCycleStatus = NonNullable<Snapshot["memory"]>;

const syncTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const memorySyncTitle = (memory: MemoryCycleStatus & { busy: boolean }) =>
  memory.busy
    ? "Syncing memory…"
    : memory.last_error
      ? `Memory sync failed: ${memory.last_error}. Click to retry`
      : memory.last_run_at
        ? `Sync memory · Last synced ${syncTime(memory.last_run_at)}`
        : "Sync memory";

interface NavigationSidebarProps {
  collapsed: boolean;
  width: number;
  snapshot: Snapshot | null;
  profiles: AgentProfile[];
  previews: ViberMessagePreview[];
  createdAtByProfile?: Record<string, string>;
  profilesError: string;
  createViber: () => void;
  selectViber: (profile: AgentProfile) => void;
  selectedViber?: string;
  teams?: TeamSummary[];
  teamsError?: string;
  selectedTeam?: string;
  selectTeam?: (team: TeamSummary) => void;
  openTool: (tool: WorkspaceTool) => void;
  toggleSidebar: () => void;
  pinnedIds?: string[];
  pinnedTeamIds?: string[];
  onViberAction?: (action: "edit" | "pin" | "delete", profile: AgentProfile) => void;
  onTeamAction?: (action: "edit" | "pin" | "delete", team: TeamSummary) => void;
  toggleRef?: Ref<HTMLButtonElement>;
  /** Present while memory is enabled. */
  memory?: MemoryCycleStatus & { busy: boolean; sync: () => Promise<void> };
}

export const collapsedSidebarWidth = 64;

const dockItems = [
  { tool: "Repositories", Icon: FolderGit2 },
  { tool: "Providers", Icon: Plug },
  { tool: "Usage", Icon: Activity },
  { tool: "Settings", Icon: Settings },
] as const;

const messageTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const messageDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });

export const NavigationSidebar = ({
  collapsed,
  width,
  snapshot,
  profiles,
  previews,
  createdAtByProfile,
  profilesError,
  createViber,
  selectViber,
  selectedViber,
  teams = [],
  teamsError = "",
  selectedTeam,
  selectTeam,
  openTool,
  toggleSidebar,
  toggleRef,
  pinnedIds = [],
  pinnedTeamIds = [],
  onViberAction,
  onTeamAction,
  memory,
}: NavigationSidebarProps) => {
  const [search, setSearch] = useState("");

  const [menu, setMenu] = useState<{
    kind: "viber" | "team";
    id: string;
    x: number;
    y: number;
    opener: HTMLElement;
  }>();

  const [vibersCollapsed, setVibersCollapsed] = useState(
    () => localStorage.getItem("vibestar.sidebar.vibersCollapsed") === "true",
  );

  const [teamsCollapsed, setTeamsCollapsed] = useState(
    () => localStorage.getItem("vibestar.sidebar.teamsCollapsed") === "true",
  );

  const focusOnExpand = useRef(false);
  const focusAfterPin = useRef<string>(null);

  const toggleSection = (section: "vibers" | "teams") => {
    const next = section === "vibers" ? !vibersCollapsed : !teamsCollapsed;
    localStorage.setItem(`vibestar.sidebar.${section}Collapsed`, String(next));

    if (section === "vibers") {
      setVibersCollapsed(next);
    } else {
      setTeamsCollapsed(next);
    }
  };

  const searchInput = useCallback((input: HTMLInputElement | null) => {
    if (input && focusOnExpand.current) {
      focusOnExpand.current = false;
      input.focus();
    }
  }, []);

  const previewsByProfile = new Map(previews.map((preview) => [preview.profile_id, preview]));
  const today = new Date().toDateString();

  const query = search.trim().toLowerCase();

  const visibleProfiles =
    collapsed || !query
      ? profiles
      : profiles.filter((profile) =>
          `${profile.name} ${profile.description || ""}`.toLowerCase().includes(query),
        );

  const visibleTeams =
    collapsed || !query
      ? teams
      : teams.filter((team) =>
          `${team.name} ${team.description || ""}`.toLowerCase().includes(query),
        );

  const vibersOpen = collapsed || !!query ? true : !vibersCollapsed;
  const teamsOpen = collapsed || !!query ? true : !teamsCollapsed;

  const pinned = pinnedIds
    .map((id) => visibleProfiles.find((profile) => profile.id === id))
    .filter((profile) => profile !== undefined);

  const unpinned = visibleProfiles.filter((profile) => !pinnedIds.includes(profile.id));
  const pinnedTeams = visibleTeams.filter((team) => pinnedTeamIds.includes(team.id));
  const unpinnedTeams = visibleTeams.filter((team) => !pinnedTeamIds.includes(team.id));
  const orderedTeams = [...pinnedTeams, ...unpinnedTeams];
  const menuProfile = profiles.find((profile) => profile.id === menu?.id);
  const menuTeam = teams.find((team) => team.id === menu?.id);
  const menuTarget = menu?.kind === "viber" ? menuProfile : menuTeam;

  const closeMenu = () => {
    setMenu(undefined);
    menu?.opener.focus();
  };

  const openMenu = (event: MouseEvent<HTMLButtonElement>, kind: "viber" | "team", id: string) => {
    if (kind === "viber" ? !onViberAction : !onTeamAction) {
      return;
    }

    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();

    setMenu({
      kind,
      id,
      x: Math.max(8, Math.min(window.innerWidth - 192, (event.clientX || bounds.right) + 6)),
      y: Math.max(8, Math.min(window.innerHeight - 190, (event.clientY || bounds.top) + 6)),
      opener: event.currentTarget,
    });
  };

  const renderProfile = (profile: AgentProfile, pinnedTile = false) => {
    const message = previewsByProfile.get(profile.id);
    const dateTime = message?.created_at || createdAtByProfile?.[profile.id];
    const date = dateTime ? new Date(dateTime) : null;

    const preview = message
      ? message.content.replace(/\s+/g, " ").trim()
      : dateTime && viberGreeting(profile.name);

    const timestamp = date?.toDateString() === today ? messageTime : messageDate;

    return (
      <button
        type="button"
        className={`sidebar-viber ${pinnedTile ? "sidebar-pinned-viber" : ""}`}
        key={profile.id}
        ref={(button) => {
          if (button && focusAfterPin.current === profile.id) {
            focusAfterPin.current = null;
            button.focus();
          }
        }}
        aria-current={selectedViber === profile.id ? "page" : undefined}
        onClick={() => selectViber(profile)}
        onContextMenu={(event) => openMenu(event, "viber", profile.id)}
        aria-label={collapsed || pinnedTile ? `Chat with ${profile.name}` : undefined}
        title={
          pinnedTile
            ? `${profile.name}${preview ? ` · ${preview}` : ""}`
            : `Chat with ${profile.name}`
        }
      >
        <ViberProfileAvatar profile={profile} />
        {pinnedTile && !collapsed && <strong className="w-full truncate">{profile.name}</strong>}
        {!collapsed && !pinnedTile && (
          <span className="sidebar-viber-details">
            <strong>{profile.name}</strong>
            {date && Number.isFinite(date.getTime()) && (
              <time dateTime={dateTime} title={date.toLocaleString()}>
                {timestamp.format(date)}
              </time>
            )}
            {preview && <small>{preview}</small>}
          </span>
        )}
      </button>
    );
  };

  const renderTeam = (team: TeamSummary) => {
    const dateTime = team.latest_message?.created_at ?? team.updated_at;
    const date = dateTime ? new Date(dateTime) : null;
    const pinned = pinnedTeamIds.includes(team.id);

    const preview = team.latest_message
      ? teamMessagePreview(team.latest_message.content)
      : team.description || "No messages yet";

    const timestamp = date?.toDateString() === today ? messageTime : messageDate;

    return (
      <button
        type="button"
        className="sidebar-viber sidebar-team"
        key={team.id}
        aria-current={selectedTeam === team.id ? "page" : undefined}
        aria-label={collapsed ? `Team ${team.name}` : undefined}
        title={collapsed ? `Team ${team.name}${preview ? ` · ${preview}` : ""}` : undefined}
        onClick={() => selectTeam?.(team)}
        onContextMenu={(event) => openMenu(event, "team", team.id)}
      >
        <TeamAvatar team={team} profiles={profiles} />
        {!collapsed && (
          <span className="sidebar-viber-details">
            <strong className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{team.name}</span>
              {pinned && <Pin size={11} className="shrink-0 text-ink-muted" aria-hidden="true" />}
            </strong>
            {date && Number.isFinite(date.getTime()) && (
              <time dateTime={dateTime} title={date.toLocaleString()}>
                {timestamp.format(date)}
              </time>
            )}
            {preview && <small>{preview}</small>}
          </span>
        )}
      </button>
    );
  };

  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";

  return (
    <aside
      className={`sidebar flex flex-none flex-col min-w-0 min-h-0 text-foreground ${collapsed ? "sidebar-collapsed" : ""}`}
      style={{ width }}
      aria-label="Workspace navigation"
    >
      <div className="sidebar-brand-header flex items-center justify-between flex-[0_0_42px] pt-2 pb-1">
        {!collapsed && (
          <span className="flex min-w-0 items-center gap-2">
            <VibestarLogo className="size-7 shrink-0" />
            <span className="sidebar-brand-title">Vibestar</span>
          </span>
        )}
        <button
          ref={toggleRef}
          type="button"
          className="sidebar-icon-button"
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
          title={`${toggleLabel} (Ctrl+B)`}
          onClick={toggleSidebar}
        >
          <ToggleIcon size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="sidebar-content">
        <div className="sidebar-header">
          {collapsed ? (
            <button
              type="button"
              className="sidebar-icon-button"
              aria-label="Search vibers"
              title="Search vibers"
              onClick={() => {
                focusOnExpand.current = true;
                toggleSidebar();
              }}
            >
              <Search size={18} aria-hidden="true" />
            </button>
          ) : (
            <div className="sidebar-search">
              <label>
                <Search size={16} aria-hidden="true" />
                <input
                  ref={searchInput}
                  type="search"
                  aria-label="Search vibers"
                  placeholder="Search"
                  autoComplete="off"
                  spellCheck={false}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && search && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      event.stopPropagation();
                      setSearch("");
                    }
                  }}
                />
              </label>
              <button
                type="button"
                className="sidebar-new-viber"
                aria-label="Create Viber"
                title="Create Viber"
                onClick={createViber}
                disabled={!snapshot}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <div className="sidebar-vibers" role="region" aria-label="Viber list">
          {profilesError && (
            <p
              role="alert"
              className={collapsed ? "sidebar-rail-error" : "error"}
              title={profilesError}
            >
              {collapsed && <CircleAlert size={16} aria-hidden="true" />}
              <span className={collapsed ? "sr-only" : undefined}>{profilesError}</span>
            </p>
          )}

          {collapsed ? (
            <>
              {pinned.map((profile) => renderProfile(profile, true))}
              {unpinned.map((profile) => renderProfile(profile))}
              {orderedTeams.map(renderTeam)}
            </>
          ) : (
            <>
              {pinned.length > 0 && (
                <div className="sidebar-pinned" aria-label="Pinned Vibers" role="group">
                  {pinned.map((profile) => renderProfile(profile, true))}
                </div>
              )}

              <section className="sidebar-section" aria-label="Vibers">
                <button
                  type="button"
                  className="sidebar-section-header"
                  aria-expanded={vibersOpen}
                  aria-controls="sidebar-vibers-list"
                  onClick={() => toggleSection("vibers")}
                >
                  <span>Vibers</span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={`ml-auto${vibersOpen ? "" : " transform-[-rotate(90deg)]"}`}
                  />
                </button>
                <div id="sidebar-vibers-list" className="sidebar-section-list" hidden={!vibersOpen}>
                  {visibleProfiles.length === 0 ? (
                    <p className="px-3 py-4 text-ink-muted text-[12px] text-center">
                      {query ? "No matching vibers" : "No vibers created yet"}
                    </p>
                  ) : (
                    unpinned.map((profile) => renderProfile(profile))
                  )}
                </div>
              </section>

              {(teams.length > 0 || teamsError) && (
                <section className="sidebar-section" aria-label="Teams">
                  <button
                    type="button"
                    className="sidebar-section-header"
                    aria-expanded={teamsOpen}
                    aria-controls="sidebar-teams-list"
                    onClick={() => toggleSection("teams")}
                  >
                    <span>Teams</span>
                    <ChevronDown
                      size={14}
                      aria-hidden="true"
                      className={`ml-auto${teamsOpen ? "" : " transform-[-rotate(90deg)]"}`}
                    />
                  </button>
                  <div id="sidebar-teams-list" className="sidebar-section-list" hidden={!teamsOpen}>
                    {teamsError && (
                      <p role="alert" className="error" title={teamsError}>
                        {teamsError}
                      </p>
                    )}
                    {visibleTeams.length === 0 ? (
                      query ? (
                        <p className="px-3 py-4 text-ink-muted text-[12px] text-center">
                          No matching teams
                        </p>
                      ) : null
                    ) : (
                      orderedTeams.map(renderTeam)
                    )}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {menu && menuTarget && (
        <div
          className="fixed inset-0 z-30"
          onPointerDown={closeMenu}
          onContextMenu={(event) => {
            event.preventDefault();
            closeMenu();
          }}
        >
          <div
            className="sidebar-viber-menu"
            role="group"
            aria-label={`Actions for ${menuTarget.name}`}
            style={{ left: menu.x, top: menu.y }}
            onPointerDown={(event) => event.stopPropagation()}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setMenu(undefined);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                closeMenu();
              }
            }}
          >
            {(
              [
                [
                  "pin",
                  (menu.kind === "viber" ? pinnedIds : pinnedTeamIds).includes(menu.id)
                    ? "Unpin"
                    : "Pin",
                  (menu.kind === "viber" ? pinnedIds : pinnedTeamIds).includes(menu.id)
                    ? PinOff
                    : Pin,
                ],
                ["edit", "Edit", SquarePen],
                ["delete", "Delete", Trash2],
              ] as const
            ).map(([action, label, Icon], index) => (
              <button
                type="button"
                key={action}
                autoFocus={index === 0}
                onClick={() => {
                  if (action === "pin" && menu.kind === "viber") {
                    focusAfterPin.current = menu.id;
                    setMenu(undefined);
                  } else {
                    closeMenu();
                  }

                  if (menu.kind === "viber" && menuProfile) {
                    onViberAction?.(action, menuProfile);
                  } else if (menu.kind === "team" && menuTeam) {
                    onTeamAction?.(action, menuTeam);
                  }
                }}
              >
                <Icon size={15} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <nav className="sidebar-dock" aria-label="Workspace tools">
        {dockItems
          .filter(({ tool }) => !collapsed || tool === "Settings")
          .map(({ tool, Icon }) => (
            <div key={tool} className="sidebar-dock-item">
              <button
                type="button"
                aria-label={tool}
                title={collapsed ? tool : undefined}
                aria-haspopup="dialog"
                onClick={() => openTool(tool)}
              >
                <Icon aria-hidden="true" />
              </button>
              {!collapsed && (
                <span className="sidebar-dock-label" aria-hidden="true">
                  {tool}
                </span>
              )}
            </div>
          ))}
        {memory && (
          <button
            type="button"
            className="sidebar-refresh"
            aria-label="Sync memory"
            aria-description={memory.last_error ?? undefined}
            title={memorySyncTitle(memory)}
            disabled={memory.busy}
            aria-busy={memory.busy || undefined}
            onClick={() => void memory.sync()}
          >
            <RefreshCw
              aria-hidden="true"
              className={memory.busy ? "motion-safe:animate-spin" : undefined}
            />
            {memory.last_error && <span className="sidebar-refresh-dot" aria-hidden="true" />}
          </button>
        )}
      </nav>
    </aside>
  );
};
