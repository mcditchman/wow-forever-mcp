-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- Settings defaults, scan retention and the chat filter, used by Core.lua and Options.lua.
WFM = WFM or {}

local CHAT = { all = true, results = true, none = true }
local KEEP_MIN, KEEP_MAX = 1, 5

function WFM.DefaultSettings()
  return {
    passive = true, chat = "results", keep = 3,
    recordSearches = true, recordSales = true, recordInventory = true, cheapOnOpen = false, showMinimap = true, minimapAngle = 200,
    windowPos = nil, windowOpen = false,
  }
end

-- Fills missing or invalid keys of `t` (a new table when nil) with the defaults and returns it.
function WFM.NormalizeSettings(t)
  t = type(t) == "table" and t or {}
  local d = WFM.DefaultSettings()
  t.autoScan = nil -- gone: a full scan only runs on request
  for _, name in ipairs({ "passive", "recordSearches", "recordSales", "recordInventory", "cheapOnOpen", "showMinimap", "windowOpen" }) do
    if type(t[name]) ~= "boolean" then
      t[name] = d[name]
    end
  end
  local angle = type(t.minimapAngle) == "number" and t.minimapAngle == t.minimapAngle and t.minimapAngle or d.minimapAngle
  t.minimapAngle = math.max(0, math.min(360, angle))
  local pos = t.windowPos
  if type(pos) ~= "table" or type(pos.point) ~= "string" or type(pos.x) ~= "number" or type(pos.y) ~= "number" then
    t.windowPos = nil
  end
  if not CHAT[t.chat] then
    t.chat = d.chat
  end
  local keep = type(t.keep) == "number" and t.keep == t.keep and math.floor(t.keep) or d.keep
  t.keep = math.max(KEEP_MIN, math.min(KEEP_MAX, keep))
  return t
end

-- A SavedVariables table of any version -> a version-2 table. Version 1 keeps its unsent scans,
-- settings and send times; anything unusable starts empty.
function WFM.UpgradeDB(t)
  t = type(t) == "table" and t or {}
  t.version = 2
  if type(t.scans) ~= "table" then
    t.scans = {}
  end
  if type(t.cheapest) ~= "table" then
    t.cheapest = {}
  end
  for _, name in ipairs({ "posts", "mail", "owned", "characters", "suffixes", "inventory" }) do
    if type(t[name]) ~= "table" then
      t[name] = {}
    end
  end
  t.settings = WFM.NormalizeSettings(t.settings)
  return t
end

-- Drops all but the newest `keep` captures (the list is oldest first), in place.
function WFM.TrimCaptures(list, keep)
  local drop = #list - math.max(0, keep)
  if drop <= 0 then
    return
  end
  local n = #list
  for i = 1, n - drop do
    list[i] = list[i + drop]
  end
  for i = n - drop + 1, n do
    list[i] = nil
  end
end

-- Drops scan records in place: at most one unfinished record stays (the newest), and only
-- finished records count against `keep`, so a cut-short scan never pushes out a finished one.
function WFM.TrimScans(scans, keep)
  local newestUnfinished
  for i = #scans, 1, -1 do
    if not scans[i].finished then
      newestUnfinished = i
      break
    end
  end
  local finished = 0
  for i = 1, #scans do
    if scans[i].finished then
      finished = finished + 1
    end
  end
  local kept, n = {}, 0
  local skip = math.max(0, finished - keep) -- the oldest finished records go first
  for i = 1, #scans do
    local s = scans[i]
    if s.finished then
      if skip > 0 then
        skip = skip - 1
      else
        n = n + 1
        kept[n] = s
      end
    elseif i == newestUnfinished then
      n = n + 1
      kept[n] = s
    end
  end
  for i = #scans, 1, -1 do
    scans[i] = nil
  end
  for i = 1, n do
    scans[i] = kept[i]
  end
end

-- kind: "progress" (updates while a scan runs), "result" (a scan starting, its outcome, problems)
-- or "reply" (to a slash command).
function WFM.ChatAllows(chat, kind)
  if kind == "reply" or chat == "all" then
    return true
  end
  if chat == "none" then
    return false
  end
  return kind ~= "progress"
end

-- 190944 -> "190,944"
function WFM.Thousands(n)
  local s, k = string.format("%.0f", n), 1
  while k > 0 do
    s, k = string.gsub(s, "^(-?%d+)(%d%d%d)", "%1,%2")
  end
  return s
end

-- Seconds -> "45 s ago" or "3 min ago".
function WFM.AgeText(seconds)
  seconds = math.max(0, seconds)
  if seconds < 120 then
    return string.format("%.0f s ago", seconds)
  end
  return string.format("%.0f min ago", math.floor(seconds / 60))
end

-- Seconds -> "45 s ago", "12 min ago", or from 120 min on "3 h ago".
local function WindowAge(seconds)
  seconds = math.max(0, seconds)
  if seconds >= 7200 then
    return string.format("%.0f h ago", math.floor(seconds / 3600))
  end
  return WFM.AgeText(seconds)
end

WFM.WindowAge = WindowAge

-- The "Cheapest prices: ..." line shared by the WF window and the options panel.
-- info.capture = { endedAt, items, coverage, fullSource, open = true while it is the open capture } or nil.
local function CheapestLine(info)
  local c = info.capture
  if not c then
    return "Cheapest prices: none yet"
  end
  -- Only a full (blank) read has a source: a search that reached its last page is still searches.
  local full = c.coverage == "full"
  local source = full and c.fullSource == "other" and "another addon" or full and c.fullSource == "self" and "your scan"
    or "searches"
  local age = c.open and "now" or WindowAge((info.now or 0) - (c.endedAt or info.now or 0))
  return string.format("Cheapest prices: %s \194\183 %s items (%s)%s", age, WFM.Thousands(c.items or 0), source,
    c.coverage == "partial" and " (partial)" or "")
end

-- The panel's status lines. info = { last = scan record or nil, now = time(), unsent = n,
-- cooldownLeft = seconds, capture = as WindowLines (the cheapest prices line) or nil,
-- reading = { next, total, waiting = auctions whose item info is loading } or nil }.
function WFM.PanelStatus(info)
  local lines = {}
  local last = info.last
  if last then
    lines[1] = string.format("Last scan: %s AH \194\183 %s auctions \194\183 %s", tostring(last.ahFaction),
      WFM.Thousands(last.auctions or 0), WFM.AgeText(info.now - (last.startedAt or info.now)))
  else
    lines[1] = "Last scan: none yet"
  end
  lines[2] = CheapestLine(info)
  lines[3] = string.format("Unsent scans: %.0f   (/wf send or the button below)", info.unsent)
  local left = info.cooldownLeft or 0
  lines[4] = "Next full scan allowed in: " .. (left > 0 and string.format("%.0f min", math.ceil(left / 60)) or "now")
  if info.reading then
    lines[5] = WFM.ReadingText(info.reading)
  end
  return lines
end

-- "Reading now: 500/1,200", plus " · loading item info, N left" while item info loads.
function WFM.ReadingText(r)
  local text = string.format("Reading now: %s/%s", WFM.Thousands(r.next), WFM.Thousands(r.total))
  if r.waiting then
    text = text .. string.format(" \194\183 loading item info, %s left", WFM.Thousands(r.waiting))
  end
  return text
end

-- The WF window's status lines. info = { ahFaction, capture = { endedAt, items, coverage, fullSource,
-- open = true while it is the open capture } or nil, now, lastFullAt, cooldownLeft, unsent,
-- inventory = { bagsAt, bankAt } or nil, cheapScan = { pages, items } or nil, fullReading = { next, total, waiting } or nil }.
function WFM.WindowLines(info)
  local dot = " \194\183 "
  local lines = {}
  lines[1] = info.ahFaction and (tostring(info.ahFaction) .. " AH") or "AH unknown"
  lines[2] = CheapestLine(info)
  local full = info.lastFullAt and WindowAge((info.now or 0) - info.lastFullAt) or "none yet"
  local left = info.cooldownLeft or 0
  lines[3] = "Full scan: " .. full .. dot .. (left > 0 and string.format("next allowed in %.0f min", math.ceil(left / 60)) or "next allowed now")
  lines[4] = string.format("Unsent: %.0f", info.unsent or 0)
  if info.salesNew ~= nil then
    lines[#lines + 1] = string.format("Sales record: %.0f new since last send", info.salesNew)
  end
  if info.inventory then
    local now = info.now or 0
    local function seen(at)
      return at and WindowAge(now - at) or "not seen yet"
    end
    lines[#lines + 1] = "Inventory: bags " .. seen(info.inventory.bagsAt) .. dot .. "bank " .. seen(info.inventory.bankAt)
  end
  if info.cheapScan then
    lines[#lines + 1] = string.format("Cheapest scan: page %.0f%s%s items", info.cheapScan.pages or 0, dot, WFM.Thousands(info.cheapScan.items or 0))
  end
  if info.fullReading then
    lines[#lines + 1] = WFM.ReadingText(info.fullReading)
  end
  return lines
end

-- After the first pass over the game's copy, the game still has to send item info for auctions
-- whose item this client hasn't seen; tens of thousands can take well over 10 s. Keep waiting while
-- it arrives. w = { unloaded = auctions left, startedAt = when the wait began, progressAt = when an
-- auction last loaded }. Returns "done", "wait" or "stalled".
local LOAD_STALL = 20 -- seconds without a newly loaded auction
local LOAD_MAX = 180  -- seconds in all

function WFM.LoadWait(w, now)
  if w.unloaded <= 0 then
    return "done"
  end
  if now - w.progressAt >= LOAD_STALL or now - w.startedAt >= LOAD_MAX then
    return "stalled"
  end
  return "wait"
end

-- Where the minimap button sits: angle in degrees (0 = right, 90 = up), radius in pixels from
-- the minimap centre. Returns x, y offsets rounded to whole pixels.
function WFM.MinimapPosition(angle, radius)
  local rad = math.rad(angle)
  return math.floor(math.cos(rad) * radius + 0.5), math.floor(math.sin(rad) * radius + 0.5)
end

-- The reverse, for dragging: the cursor's offset from the minimap centre -> an angle in 0-360.
function WFM.MinimapAngle(dx, dy)
  local deg = math.deg((math.atan2 or math.atan)(dy, dx))
  if deg < 0 then
    deg = deg + 360
  end
  return deg
end

-- What sending from the minimap button does. info = { unsent = n, reading = true while a scan is
-- being read, warned = the warning was already shown }. Returns "nothing", "warn" or "send".
function WFM.SendGuard(info)
  if info.reading and not info.warned then
    return "warn"
  end
  if info.unsent <= 0 and not info.reading then
    return "nothing"
  end
  return "send"
end
