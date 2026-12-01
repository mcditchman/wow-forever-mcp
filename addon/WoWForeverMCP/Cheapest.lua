-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- Cheapest-price captures: the cheapest price and total quantity per item, seen in AH browse results.
--   data = item { ";" item }    items sorted by raw key
--   item = rawKey "|" minPrice "|" totalQuantity "|" seenAt offset from startedAt (seconds)
WFM = WFM or {}

local function int(n)
  return string.format("%.0f", n)
end

local function empty(t)
  return t == nil or (type(t) == "table" and next(t) == nil)
end

-- A browse row's itemKey -> "itemID:itemLevel:itemSuffix:battlePetSpeciesID" (nil without an item id).
function WFM.RawKey(itemKey)
  if type(itemKey) ~= "table" or not itemKey.itemID then
    return nil
  end
  return int(itemKey.itemID) .. ":" .. int(itemKey.itemLevel or 0) .. ":" .. int(itemKey.itemSuffix or 0)
    .. ":" .. int(itemKey.battlePetSpeciesID or 0)
end

-- True for a search of the whole AH: no search text, no filters, no class filters (sorts don't matter).
function WFM.IsBlankQuery(query)
  if type(query) ~= "table" then
    return false
  end
  return (query.searchString == nil or query.searchString == "") and empty(query.filters) and empty(query.itemClassFilters)
end

local Capture = {}
Capture.__index = Capture

function WFM.NewCapture(startedAt)
  return setmetatable({ startedAt = startedAt, rows = {}, count = 0, fullBlank = false }, Capture)
end

-- The newest `seenAt` per key wins; rows without a price are ignored.
function Capture:Add(rawKey, minPrice, totalQty, seenAt)
  if not rawKey or type(minPrice) ~= "number" or minPrice <= 0 then
    return
  end
  local row = self.rows[rawKey]
  if not row then
    row = {}
    self.rows[rawKey] = row
    self.count = self.count + 1
  elseif row.seenAt > seenAt then
    return
  end
  row.price, row.qty, row.seenAt = minPrice, totalQty or 0, seenAt
end

-- The results reached the last page. source: "self" or "other"; blank: the query was a blank one.
-- A blank full read is never replaced by a later one that isn't.
function Capture:MarkFull(at, source, blank)
  if self.fullAt and self.fullBlank and not blank then
    return
  end
  self.fullAt, self.fullSource, self.fullBlank = at, source, blank and true or false
end

function Capture:Count()
  return self.count
end

-- The saved table, or nil when nothing was captured. `meta` fields are copied in as they are.
function Capture:Record(meta)
  if self.count == 0 then
    return nil
  end
  local keys = {}
  for k in pairs(self.rows) do
    keys[#keys + 1] = k
  end
  table.sort(keys)
  local parts, last = {}, self.startedAt
  for i, k in ipairs(keys) do
    local row = self.rows[k]
    if row.seenAt > last then
      last = row.seenAt
    end
    parts[i] = k .. "|" .. int(row.price) .. "|" .. int(row.qty) .. "|" .. int(math.max(0, row.seenAt - self.startedAt))
  end
  local r = {}
  for k, v in pairs(meta or {}) do
    r[k] = v
  end
  r.id = r.id or ("c" .. int(self.startedAt) .. "-" .. tostring(r.character or ""))
  r.startedAt = self.startedAt
  r.endedAt = r.endedAt or last
  r.coverage = (self.fullAt and self.fullBlank) and "full" or "partial"
  r.fullAt, r.fullSource = self.fullAt, self.fullSource
  if self.fullAt then
    r.fullBlank = self.fullBlank
  end
  r.items = self.count
  r.data = table.concat(parts, ";")
  return r
end

-- Our own cheapest scan: one blank browse query, then one "more" request per page until the results
-- are full. One request is in flight at a time. state.status: "idle" | "waiting" (a request is out)
-- | "done" | "stopped"; state.pages counts the answers, state.sentAt is when the last request went out.
local ANSWER_WAIT = 30 -- seconds without an answer: the game dropped the request

function WFM.NewScanState()
  return { status = "idle", pages = 0 }
end

-- event: "start", "other-query" (a SendBrowseQuery that isn't ours), "tick", or
-- { name = "answer", full = bool } (a page of our results; full when it was the last).
-- Updates `state` and returns what to do: "send-first" | "send-more" | "finish" | "stop-search"
-- | "stop-timeout" | "none".
function WFM.ScanStep(state, event, now)
  local name = type(event) == "table" and event.name or event
  local waiting = state.status == "waiting"
  if name == "start" then
    if waiting then
      return "none"
    end
    state.status, state.pages, state.startedAt, state.sentAt = "waiting", 0, now, now
    return "send-first"
  end
  if not waiting then
    return "none"
  end
  if name == "answer" then
    state.pages = state.pages + 1
    if type(event) == "table" and event.full then
      state.status = "done"
      return "finish"
    end
    state.sentAt = now
    return "send-more"
  elseif name == "other-query" then
    state.status = "stopped"
    return "stop-search"
  elseif name == "tick" and now - state.sentAt >= ANSWER_WAIT then
    state.status = "stopped"
    return "stop-timeout"
  end
  return "none"
end
