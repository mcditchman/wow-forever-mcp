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

-- The panel's status lines. info = { last = scan record or nil, now = time(), unsent = n,
-- cooldownLeft = seconds, reading = { next, total, waiting = auctions whose item info is loading } or nil }.
function WFM.PanelStatus(info)
  local lines = {}
  local last = info.last
  if last then
    lines[1] = string.format("Last scan: %s AH \194\183 %s auctions \194\183 %s", tostring(last.ahFaction),
      WFM.Thousands(last.auctions or 0), WFM.AgeText(info.now - (last.startedAt or info.now)))
  else
    lines[1] = "Last scan: none yet"
  end
  lines[2] = string.format("Unsent scans: %.0f   (/wf send or the button below)", info.unsent)
  local left = info.cooldownLeft or 0
  lines[3] = "Next full scan allowed in: " .. (left > 0 and string.format("%.0f min", math.ceil(left / 60)) or "now")
  local r = info.reading
  if r then
    lines[4] = string.format("Reading now: %s/%s", WFM.Thousands(r.next), WFM.Thousands(r.total))
    if r.waiting then
      lines[4] = lines[4] .. string.format(" \194\183 loading item info, %s left", WFM.Thousands(r.waiting))
    end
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
