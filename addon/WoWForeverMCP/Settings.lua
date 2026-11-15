-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- Settings defaults, scan retention and the chat filter, used by Core.lua and Options.lua.
WFM = WFM or {}

local CHAT = { all = true, results = true, none = true }
local KEEP_MIN, KEEP_MAX = 1, 5

function WFM.DefaultSettings()
  return { autoScan = true, passive = true, chat = "results", keep = 3 }
end

-- Fills missing or invalid keys of `t` (a new table when nil) with the defaults and returns it.
function WFM.NormalizeSettings(t)
  t = type(t) == "table" and t or {}
  local d = WFM.DefaultSettings()
  if type(t.autoScan) ~= "boolean" then
    t.autoScan = d.autoScan
  end
  if type(t.passive) ~= "boolean" then
    t.passive = d.passive
  end
  if not CHAT[t.chat] then
    t.chat = d.chat
  end
  local keep = type(t.keep) == "number" and t.keep == t.keep and math.floor(t.keep) or d.keep
  t.keep = math.max(KEEP_MIN, math.min(KEEP_MAX, keep))
  return t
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

-- kind: "progress" (scan under way), "result" (a scan's outcome, problems) or "reply" (to a slash command).
function WFM.ChatAllows(chat, kind)
  if kind == "reply" or chat == "all" then
    return true
  end
  if chat == "none" then
    return false
  end
  return kind ~= "progress"
end
