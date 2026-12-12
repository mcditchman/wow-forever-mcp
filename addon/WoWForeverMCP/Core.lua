-- WoW glue: asks the game for its full copy of the auction house (C_AuctionHouse.ReplicateItems),
-- reads it a few hundred auctions per frame, and saves one scan record per copy in
-- WOWFOREVERMCP_DB.scans (fields: src/auction/gameFormat.ts GameScanRecord). The pure parts
-- (variant keys, aggregation, encoding) are in Encode.lua.
-- It also records AH browse results into one cheapest-price capture per AH visit (WOWFOREVERMCP_DB.cheapest)
-- and runs our own cheapest scan: a blank browse query paged to the end (pure parts in Cheapest.lua).
-- Lua 5.1: no goto, no //, numbers printed with %.0f.
local ADDON = ...

local COOLDOWN = 15 * 60 -- the game gives the full copy once every 15 minutes
local ASK_WAIT = 20      -- seconds without REPLICATE_ITEM_LIST_UPDATE after asking: the game said "not now"
local CHUNK = 500        -- auctions read per frame
local RETRY_EVERY = 1    -- seconds between passes over auctions whose item isn't loaded yet
local RE_REQUEST = 5     -- seconds without progress before asking for their item info again
local NOTE_EVERY = 15    -- seconds between "still loading" lines (chat setting All)
-- How long to wait for item info: WFM.LoadWait (Settings.lua).
local SAME_COPY = 120    -- another REPLICATE_ITEM_LIST_UPDATE this soon is the same copy again
local DB_VERSION = 2
local CHEAP_ON_OPEN = 1.5 -- seconds after AUCTION_HOUSE_SHOW, so the AH UI's own first query goes first
local PAGE_NOTE = 10      -- a page line every this many pages of our cheapest scan (chat setting All)

-- SPIKE: settle in game. The neutral (Blackwater) auction houses: Booty Bay (Stranglethorn Vale),
-- Gadgetzan (Tanaris), Everlook (Winterspring). Map ids from C_Map.GetBestMapForUnit("player");
-- town names are the English fallback.
local NEUTRAL_MAPS = { [1434] = true, [1446] = true, [1452] = true }
local NEUTRAL_TOWNS = { ["Booty Bay"] = true, ["Gadgetzan"] = true, ["Everlook"] = true }

-- SPIKE: settle in game. The rules checked for the ruleset label.
local RULES = { "HardcoreRuleset", "PvPRuleset", "RPRuleset" }

local REGION_BY_NUMBER = { [1] = "us", [2] = "kr", [3] = "eu", [4] = "tw", [5] = "cn" }

local db              -- WOWFOREVERMCP_DB, once ADDON_LOADED
local ahOpen = false
local ask             -- { token } while waiting for the game's answer
local askToken = 0
local read            -- the read in progress
local sendAnyway = false
local session = {
  unsent = 0,          -- scans saved since the last UI load
  lastAsk = "none",    -- what became of the last ask
  lastRead = nil,      -- { total, noBuyout, seconds }
  sampleBonus = nil,   -- { link, key }: the first link whose key has bonus ids
  sampleSuffix = nil,  -- { link, key }: the first link with a suffix id (item string field 7)
  commodityError = nil,
  readError = nil,
  readAt = nil,        -- time() the last read started
  missingEvents = {},
  unsentCaptures = 0,  -- captures saved since the last UI load
  hookCalls = 0, hookBlank = 0, hookOwn = 0, -- SendBrowseQuery calls the hook saw
  updated = 0, added = 0,                    -- browse result events seen
  sampleRows = {},     -- the first three browse rows, as text
  suffixSeen = false,  -- an itemSuffix other than 0 was seen
  hookError = nil,
  captureError = nil,
}

-- Browse-result capture (one per AH visit).
local capture             -- the open capture, or nil
local lastCapture         -- the newest capture record saved this session
local newestQuery         -- { blank, own, at } of the newest SendBrowseQuery the hook saw
local ownMark             -- true from WFM.MarkOwnQuery until our own query has gone out
local queryCount = 0      -- SendBrowseQuery calls the hook saw
local updatedAtCount = 0  -- queryCount at the last UPDATED event
local resultsFor = { blank = false, own = false } -- the query the current results answer
local resultsKnown = false   -- an UPDATED was seen, so resultsFor is set
local otherQuerySeen = false -- a query we didn't send went out during this AH visit
local firstPageMissing = false -- the current results' first page couldn't be read, so they never make the capture full

-- Our own cheapest scan while it runs: { step = WFM.ScanStep state, items, startedAt = time(), answered }.
local cheap
local CheapAnswer -- (rowCount, isFirst), defined with the scan below

---------------------------------------------------------------- helpers

-- kind: "progress", "result" (the default) or "reply" to a slash command; see WFM.ChatAllows.
local function Say(msg, kind)
  if db and db.settings and not WFM.ChatAllows(db.settings.chat, kind or "result") then
    return
  end
  print("WF: " .. msg)
end

-- Tells the options panel (if it is built) that the status changed.
local function Changed()
  if WFM.OnScanChanged then
    pcall(WFM.OnScanChanged)
  end
  if WFM.OnWindowChanged then
    pcall(WFM.OnWindowChanged)
  end
end

-- WoW may hand out "secret" values that can't be compared: treat them as missing.
local function Plain(v)
  if issecretvalue and issecretvalue(v) then
    return nil
  end
  return v
end

-- pcall that also copes with a missing function.
local function Try(fn, ...)
  if type(fn) ~= "function" then
    return false, "missing"
  end
  return pcall(fn, ...)
end

local function Later(seconds, fn)
  if C_Timer and C_Timer.After then
    C_Timer.After(seconds, fn)
  end
end

-- 190944 -> "190,944"
local function Num(n)
  local s, k = string.format("%.0f", n), 1
  while k > 0 do
    s, k = string.gsub(s, "^(-?%d+)(%d%d%d)", "%1,%2")
  end
  return s
end

local function Count(s, needle)
  local n, pos = 0, 1
  while true do
    local at = string.find(s, needle, pos, true)
    if not at then
      return n
    end
    n, pos = n + 1, at + #needle
  end
end

local function ServerTime()
  local ok, t = Try(GetServerTime)
  t = ok and tonumber(Plain(t))
  return t or time()
end

local function Has(tbl, name)
  return (type(tbl) == "table" and type(tbl[name]) == "function") and "yes" or "no"
end

---------------------------------------------------------------- what a scan records

-- Asks one rule check for each of RULES. Returns { [name] = bool } (nil when the check answered none).
local function AskRules(check, lookup)
  local out, any = {}, false
  for i = 1, #RULES do
    local arg = lookup(RULES[i])
    if arg ~= nil then
      local ok, on = Try(check, arg)
      on = ok and Plain(on)
      if ok and type(on) == "boolean" then
        out[RULES[i]], any = on, true
      elseif ok and type(on) == "number" then
        out[RULES[i]], any = on ~= 0, true
      end
    end
  end
  return any and out or nil
end

-- The rules and the API that answered: C_GameRules first, then a global IsRuleActive.
local function ActiveRules()
  if C_GameRules and C_GameRules.IsGameRuleActive and Enum and Enum.GameRule then
    local rules = AskRules(C_GameRules.IsGameRuleActive, function(name) return Enum.GameRule[name] end)
    if rules then
      return rules, "C_GameRules"
    end
  end
  if type(IsRuleActive) == "function" then
    local rules = AskRules(IsRuleActive, function(name) return name end)
    if rules then
      return rules, "IsRuleActive"
    end
  end
  return nil, "none"
end

-- "normal", "pvp", "rp", "rp-pvp", "hardcore", or "unknown" when no rule check answered.
local function Ruleset()
  local rules, source = ActiveRules()
  if not rules then
    return "unknown", source, rules
  end
  local label = "normal"
  if rules.HardcoreRuleset then
    label = "hardcore"
  elseif rules.PvPRuleset and rules.RPRuleset then
    label = "rp-pvp"
  elseif rules.PvPRuleset then
    label = "pvp"
  elseif rules.RPRuleset then
    label = "rp"
  end
  return label, source, rules
end

local function Region()
  local ok, name = Try(GetCurrentRegionName)
  name = ok and Plain(name)
  if type(name) == "string" and name ~= "" then
    return string.lower(name)
  end
  local ok2, n = Try(GetCurrentRegion)
  n = ok2 and tonumber(Plain(n))
  return (n and REGION_BY_NUMBER[n]) or "unknown"
end

local function Text(fn)
  local ok, s = Try(fn)
  s = ok and Plain(s)
  return type(s) == "string" and s or ""
end

local function Location()
  local mapID = 0
  if C_Map then
    local ok, m = Try(C_Map.GetBestMapForUnit, "player")
    mapID = ok and tonumber(Plain(m)) or 0
  end
  return mapID, Text(GetRealZoneText), Text(GetSubZoneText)
end

local function PlayerFaction()
  local ok, f = Try(UnitFactionGroup, "player")
  f = ok and Plain(f)
  return type(f) == "string" and f or "unknown"
end

local function AHFaction(mapID, zone, subzone)
  if NEUTRAL_MAPS[mapID] or NEUTRAL_TOWNS[subzone] or NEUTRAL_TOWNS[zone] then
    return "Neutral"
  end
  return PlayerFaction()
end

local function AddonVersion()
  local get = (C_AddOns and C_AddOns.GetAddOnMetadata) or GetAddOnMetadata
  local ok, v = Try(get, ADDON, "Version")
  v = ok and Plain(v)
  return type(v) == "string" and v or "?"
end

local function Interface()
  local ok, _, _, _, n = Try(GetBuildInfo)
  return ok and tonumber(Plain(n)) or 0
end

local function NewRecord(startedAt)
  local mapID, zone, subzone = Location()
  local character = Text(function() return UnitName("player") end)
  return {
    id = string.format("%.0f-%s-%.0f", startedAt, character, math.random(0, 999999)),
    startedAt = startedAt,
    endedAt = startedAt,
    finished = false,
    auctions = 0,
    unloaded = 0,
    region = Region(),
    ruleset = (Ruleset()),
    character = character,
    playerFaction = PlayerFaction(),
    ahFaction = AHFaction(mapID, zone, subzone),
    zone = zone,
    subzone = subzone,
    mapID = mapID,
    interface = Interface(),
    addon = AddonVersion(),
    data = "",
  }
end

-- NewRecord's fields without the full scan's (finished, auctions, unloaded, data); Capture:Record adds the rest.
local function NewRecordMeta()
  local mapID, zone, subzone = Location()
  return {
    character = Text(function() return UnitName("player") end),
    region = Region(),
    ruleset = (Ruleset()),
    playerFaction = PlayerFaction(),
    ahFaction = AHFaction(mapID, zone, subzone),
    zone = zone,
    subzone = subzone,
    mapID = mapID,
    interface = Interface(),
    addon = AddonVersion(),
  }
end
WFM.RecordMeta = NewRecordMeta
WFM.DB = function()
  return db
end

---------------------------------------------------------------- recording browse results

-- Saves the open capture (if it holds anything) and closes it.
local function CloseCapture()
  local c = capture
  capture = nil
  newestQuery, ownMark = nil, nil
  if not (c and db) then
    return
  end
  local ok, rec = pcall(function()
    return c:Record(NewRecordMeta())
  end)
  if not ok then
    session.captureError = tostring(rec)
    return
  end
  if rec then
    local list = db.cheapest
    list[#list + 1] = rec
    WFM.TrimCaptures(list, db.settings.keep)
    session.unsentCaptures = session.unsentCaptures + 1
    lastCapture = rec
  end
  Changed()
end

-- The hook on C_AuctionHouse.SendBrowseQuery: every call, ours or anyone's.
local function OnBrowseQuery(query)
  local blank = WFM.IsBlankQuery(query)
  local own = ownMark ~= nil
  ownMark = nil
  newestQuery = { blank = blank, own = own, at = time() }
  queryCount = queryCount + 1
  session.hookCalls = session.hookCalls + 1
  if blank then
    session.hookBlank = session.hookBlank + 1
  end
  if not own then
    otherQuerySeen = true
  end
  if own then
    session.hookOwn = session.hookOwn + 1
  end
  if WFM.OnBrowseQuerySeen then
    pcall(WFM.OnBrowseQuerySeen, own, blank)
  end
end

local function InstallHook()
  if not (C_AuctionHouse and type(C_AuctionHouse.SendBrowseQuery) == "function" and hooksecurefunc) then
    session.hookError = "no C_AuctionHouse.SendBrowseQuery to hook"
    return
  end
  local ok, err = pcall(hooksecurefunc, C_AuctionHouse, "SendBrowseQuery", function(...)
    local ok2, err2 = pcall(OnBrowseQuery, ...)
    if not ok2 then
      session.hookError = tostring(err2)
    end
  end)
  if not ok then
    session.hookError = tostring(err)
  end
end

-- Adds one browse row to the capture; the capture opens with the visit's first row.
local function AddRow(row)
  if type(row) ~= "table" or type(row.itemKey) ~= "table" then
    return
  end
  local key = WFM.RawKey(row.itemKey)
  if not key then
    return
  end
  local price = tonumber(Plain(row.minPrice)) or 0
  local qty = tonumber(Plain(row.totalQuantity)) or 0
  if #session.sampleRows < 3 then
    session.sampleRows[#session.sampleRows + 1] = string.format("%s %.0f %.0f", key, price, qty)
  end
  if not session.suffixSeen and (tonumber(Plain(row.itemKey.itemSuffix)) or 0) ~= 0 then
    session.suffixSeen = true
  end
  if not capture then
    capture = WFM.NewCapture(time())
  end
  capture:Add(key, price, qty, time())
end

-- Searches are recorded when the setting says so; our own scan's results always are. Whose results
-- they are comes from the query they answer, or before the first UPDATED from the newest query.
local function ShouldRecord()
  if db.settings.recordSearches then
    return true
  end
  if resultsKnown then
    return resultsFor.own
  end
  return newestQuery ~= nil and newestQuery.own
end

-- True when the browse results reached the last page.
local function HasFull()
  local api = C_AuctionHouse
  if not (api and api.HasFullBrowseResults) then
    return false
  end
  local ok, full = pcall(api.HasFullBrowseResults)
  return ok and Plain(full) == true
end

-- The results reached the last page: the capture is full for the query they answer.
local function CheckFull()
  if firstPageMissing or not (capture and HasFull()) then
    return
  end
  capture:MarkFull(time(), resultsFor.own and "self" or "other", resultsFor.blank)
  if resultsFor.blank and not resultsFor.own and not capture.announced then
    capture.announced = true
    Say(string.format("recorded cheapest prices from another addon's AH scan (%s items)", Num(capture:Count())))
  end
end

local function ReadRows(rows)
  if type(rows) ~= "table" then
    return
  end
  for i = 1, #rows do
    local ok, err = pcall(AddRow, rows[i])
    if not ok then
      session.captureError = tostring(err)
    end
  end
  CheckFull()
  Changed()
end

local function OnBrowseUpdated()
  session.updated = session.updated + 1
  -- The query is known only when the hook saw exactly one since the last UPDATED: after two, the
  -- results may answer either.
  if queryCount - updatedAtCount == 1 and newestQuery then
    resultsFor = { blank = newestQuery.blank, own = newestQuery.own }
  else
    resultsFor = { blank = false, own = false }
  end
  resultsKnown = true
  updatedAtCount = queryCount
  firstPageMissing = false
  -- A late page after AUCTION_HOUSE_CLOSED would open a capture that the next visit (maybe at
  -- another house) takes over.
  if not ahOpen then
    return
  end
  local ours = cheap ~= nil and resultsFor.own -- the first page of our scan's results
  if not (ours or ShouldRecord()) then
    return
  end
  local rows
  local api = C_AuctionHouse
  if api and api.GetBrowseResults then
    local ok, got = pcall(api.GetBrowseResults)
    rows = ok and type(got) == "table" and got or nil
  end
  -- Without the first page these results can't be a full read, even when later pages reach the end.
  firstPageMissing = rows == nil
  if rows and ShouldRecord() then
    ReadRows(rows)
  end
  if ours then
    CheapAnswer(type(rows) == "table" and #rows or 0, true)
  end
end

local function OnBrowseAdded(rows)
  session.added = session.added + 1
  if not ahOpen then
    return -- a late page after AUCTION_HOUSE_CLOSED (see OnBrowseUpdated)
  end
  if ShouldRecord() then
    ReadRows(rows)
  end
  -- A later page of our scan's results (never before our own query's UPDATED).
  if cheap and cheap.answered and resultsFor.own then
    CheapAnswer(type(rows) == "table" and #rows or 0, false)
  end
end

-- What the other files and the panel call.
function WFM.Capture()
  return capture
end
function WFM.LastCapture()
  return lastCapture
end
function WFM.UnsentCount()
  local scans = db and db.scans or {}
  local caps = db and db.cheapest or {}
  local n = math.min(session.unsent, #scans) + math.min(session.unsentCaptures, #caps)
  if WFM.InventoryUnsent and WFM.InventoryUnsent() then
    n = n + 1
  end
  return n
end
-- Tags the next SendBrowseQuery as ours. The sender clears the mark after the send (see SendOwn):
-- the hook doesn't run when the send throws, and the user's next query mustn't count as ours.
function WFM.MarkOwnQuery()
  ownMark = true
end

---------------------------------------------------------------- our own cheapest scan

local cheapClock = CreateFrame("Frame")
local cheapElapsed = 0

-- Sends our blank whole-AH query. Returns true, or false and the error.
local function SendOwn()
  local api = C_AuctionHouse
  if not (api and type(api.SendBrowseQuery) == "function") then
    return false, "this game has no C_AuctionHouse.SendBrowseQuery"
  end
  WFM.MarkOwnQuery()
  local ok, err = pcall(api.SendBrowseQuery, { searchString = "", sorts = {}, filters = {}, itemClassFilters = {} })
  ownMark = nil
  return ok, err
end

local function RequestMore()
  local api = C_AuctionHouse
  if not (api and type(api.RequestMoreBrowseResults) == "function") then
    return false, "this game has no C_AuctionHouse.RequestMoreBrowseResults"
  end
  return pcall(api.RequestMoreBrowseResults)
end

-- Ends our scan; `msg` (if any) goes to chat as a result line. The rows read stay in the capture.
local function EndCheap(msg)
  cheap = nil
  sendAnyway = false -- a send warning only carries over within one read
  cheapClock:SetScript("OnUpdate", nil)
  if msg then
    Say(msg)
  end
  Changed()
end

-- Does what WFM.ScanStep said.
local function CheapAct(action)
  if action == "send-more" then
    local ok, err = RequestMore()
    if not ok then
      EndCheap("cheapest scan stopped: asking for the next page failed: " .. tostring(err))
      return
    end
    local pages = cheap.step.pages
    if pages % PAGE_NOTE == 0 then
      Say(string.format("cheapest scan: page %.0f, %s items so far", pages, Num(cheap.items)), "progress")
    end
    Changed()
  elseif action == "finish" then
    EndCheap(string.format("cheapest prices for %s items in %.0f s. Send to Claude to update",
      Num(cheap.items), math.max(0, time() - cheap.startedAt)))
  elseif action == "stop-search" then
    EndCheap("cheapest scan stopped by a search; press Cheapest scan to run it again")
  elseif action == "stop-timeout" then
    EndCheap("the game didn't answer; try again")
  end
end

-- A page of our results arrived (its rows are already in the capture).
CheapAnswer = function(rowCount, isFirst)
  if isFirst then
    cheap.answered = true
  end
  cheap.items = cheap.items + rowCount
  CheapAct(WFM.ScanStep(cheap.step, { name = "answer", full = HasFull() }, time()))
end

local function CheapTick(_, elapsed)
  cheapElapsed = cheapElapsed + (elapsed or 0)
  if cheapElapsed < 1 or not cheap then
    return
  end
  cheapElapsed = 0
  CheapAct(WFM.ScanStep(cheap.step, "tick", time()))
end

-- Every SendBrowseQuery the hook sees: one that isn't ours stops our scan at once.
function WFM.OnBrowseQuerySeen(own)
  if cheap and not own then
    CheapAct(WFM.ScanStep(cheap.step, "other-query", time()))
  end
end

local function StartCheap()
  if cheap then
    return
  end
  sendAnyway = false
  if not ahOpen then
    Say("open the auction house first", "reply")
    return
  end
  if read then
    Say(string.format("already reading a full scan (%s/%s); try again when it's done", Num(read.next), Num(read.total)), "reply")
    return
  end
  if session.hookError then
    -- Without the hook, our query's answers can't be told from anyone else's.
    Say("can't run the cheapest scan: " .. session.hookError, "reply")
    return
  end
  local step = WFM.NewScanState()
  WFM.ScanStep(step, "start", time()) -- "send-first"
  cheap = { step = step, items = 0, startedAt = time(), answered = false }
  local mapID, zone, subzone = Location()
  Say(string.format("cheapest scan of the %s AH\226\128\166", AHFaction(mapID, zone, subzone))) -- "…"
  -- The hook sees this query as ours, so it can't stop the scan here.
  local ok, err = SendOwn()
  if not ok then
    EndCheap("cheapest scan couldn't start: " .. tostring(err))
    return
  end
  cheapElapsed = 0
  cheapClock:SetScript("OnUpdate", CheapTick)
  Changed()
end

-- Starts our cheapest scan, or stops it while it runs.
local function CheapScan()
  if cheap then
    EndCheap("cheapest scan stopped; the prices read so far are kept")
  else
    StartCheap()
  end
end

---------------------------------------------------------------- reading the copy

local reader = CreateFrame("Frame")

-- The commodity flag, once per item id and scan: 2 -> "c", 1 -> "i", else "?".
local function KindOf(r, itemID)
  local kind = r.kinds[itemID]
  if kind then
    return kind
  end
  kind = "?"
  local ok, status = Try(r.api.GetItemCommodityStatus, itemID)
  if ok then
    status = tonumber(Plain(status))
    if status == 2 then
      kind = "c"
    elseif status == 1 then
      kind = "i"
    end
  elseif not session.commodityError then
    session.commodityError = tostring(status)
  end
  r.kinds[itemID] = kind
  return kind
end

local function NoteSample(link, key)
  if type(link) ~= "string" then
    return
  end
  if not session.sampleBonus and string.find(key, ":", 1, true) then
    session.sampleBonus = { link = link, key = key }
  end
  if not session.sampleSuffix then
    local suffix = string.match(link, "item:[%-%d]*:[%-%d]*:[%-%d]*:[%-%d]*:[%-%d]*:[%-%d]*:([%-%d]*)")
    if suffix and suffix ~= "" and suffix ~= "0" then
      session.sampleSuffix = { link = link, key = key }
    end
  end
end

---------------------------------------------------------------- suffix names

local suffixTried = {} -- bonus sets already looked at this session (scan side)
local suffixError     -- the first error cataloging a suffix, for /wf status

-- name, link of an item id or item string once the client has it (GetItemInfo's 1st and 2nd values).
local function ItemNameLink(item)
  local fn = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  local ok, name, link = Try(fn, item)
  if not ok then
    return nil
  end
  return Plain(name), Plain(link)
end

local function ItemStats(link)
  local fn = (C_Item and C_Item.GetItemStats) or GetItemStats
  local ok, stats = Try(fn, link)
  return ok and type(stats) == "table" and stats or nil
end

-- A stat key's readable name: ITEM_MOD_STAMINA_SHORT -> "Stamina" (the game's own text).
local function StatName(k)
  local text = type(k) == "string" and _G[k]
  return type(text) == "string" and text or tostring(k)
end

-- Saves what bonus set `bonus` adds to item `itemID`, read from `link` (a version's hyperlink).
-- Returns "saved", "known" (nothing new), or nil when the base item isn't loaded yet.
local function CatalogSuffix(itemID, bonus, link)
  local baseName, baseLink = ItemNameLink(itemID)
  if not baseName then
    return nil
  end
  local suffix = WFM.SuffixOf(WFM.LinkName(link), baseName)
  local stats = WFM.StatDiff(ItemStats(link), baseLink and ItemStats(baseLink), StatName)
  local saved = WFM.NoteSuffix(db.suffixes, bonus, { name = suffix or "", item = itemID, stats = stats })
  return saved and "saved" or "known"
end

-- During a full scan: the first auction of each bonus set not yet named teaches its name.
local function NoteSuffixOf(itemID, key, link)
  local bonus = WFM.BonusPart(key)
  if not bonus or suffixTried[bonus] or type(link) ~= "string" then
    return
  end
  local known = db.suffixes[bonus]
  if known and (known.name or "") ~= "" then
    suffixTried[bonus] = true
    return
  end
  local ok, result = pcall(CatalogSuffix, itemID, bonus, link)
  if not ok then
    suffixError = suffixError or tostring(result)
    suffixTried[bonus] = true
  elseif result then
    suffixTried[bonus] = true -- nil: the base item isn't loaded; the next auction tries again
  end
end

local function SuffixCount()
  local n, named = 0, 0
  for _, e in pairs(db.suffixes) do
    n = n + 1
    if (e.name or "") ~= "" then
      named = named + 1
    end
  end
  return n, named
end

-- /wf suffixes: loads one item with each bonus id in a range and saves what each one adds.
local DUMP_ITEM = 9897            -- Jazeraint Chestguard: takes random suffixes
local DUMP_FROM, DUMP_TO = 12700, 12800
local DUMP_MAX = 2000             -- ids per dump
local DUMP_CHUNK = 25             -- ids per tick
local DUMP_TICK = 0.05            -- seconds between ticks
local DUMP_TRIES = 5              -- passes over ids the client hadn't loaded yet
local DUMP_BASE_WAIT = 20         -- half-seconds to wait for the base item
local dump                        -- { item, ids, cursor, again, tries, seen, named, saved }

local DumpTick

local function EndDump(msg)
  dump = nil
  Say(msg, "reply")
  Changed()
end

-- One id of the dump: true when done with it (saved, known or not a version), false to retry.
local function DumpOne(d, b)
  local name, link = ItemNameLink(WFM.BonusItemString(d.item, { b }))
  if not name or not link then
    return false
  end
  d.seen = d.seen + 1
  local ok, result = pcall(CatalogSuffix, d.item, tostring(b), link)
  if not ok then
    suffixError = suffixError or tostring(result)
    return true
  end
  if result == nil then
    return false
  end
  local e = db.suffixes[tostring(b)]
  if e and (e.name or "") ~= "" then
    d.named = d.named + 1
  end
  if result == "saved" then
    d.saved = d.saved + 1
  end
  return true
end

DumpTick = function()
  local d = dump
  if not d then
    return
  end
  local stop = math.min(#d.ids, d.cursor + DUMP_CHUNK - 1)
  for i = d.cursor, stop do
    local b = d.ids[i]
    if not DumpOne(d, b) then
      d.again[#d.again + 1] = b
    end
  end
  d.cursor = stop + 1
  if d.cursor <= #d.ids then
    Later(DUMP_TICK, DumpTick)
    return
  end
  if #d.again > 0 and d.tries < DUMP_TRIES then
    d.tries = d.tries + 1
    d.ids, d.again, d.cursor = d.again, {}, 1
    Later(1, DumpTick)
    return
  end
  local _, named = SuffixCount()
  EndDump(string.format("suffixes: %s ids read, %s with a suffix name, %s new or filled in (%s named in all)%s. /wf send to update Claude",
    Num(d.seen), Num(d.named), Num(d.saved), Num(named),
    #d.again > 0 and string.format("; %s never loaded", Num(#d.again)) or ""))
end

-- "/wf suffixes [from-to] [item id]"; again while running stops it.
local function DumpSuffixes(args)
  if dump then
    EndDump("suffix dump stopped; what it read so far is kept")
    return
  end
  local from, to, item = DUMP_FROM, DUMP_TO, DUMP_ITEM
  for word in string.gmatch(args or "", "%S+") do
    local a, b = WFM.ParseRange(word, DUMP_MAX)
    if a then
      from, to = a, b
    elseif string.match(word, "^%d+$") then
      item = tonumber(word)
    else
      Say(string.format("/wf suffixes [from-to] [item id]: from-to is a bonus id range of at most %s ids (default %.0f-%.0f), the item one that takes random suffixes (default %.0f)",
        Num(DUMP_MAX), DUMP_FROM, DUMP_TO, DUMP_ITEM), "reply")
      return
    end
  end
  local ids = {}
  for b = from, to do
    ids[#ids + 1] = b
  end
  dump = { item = item, ids = ids, cursor = 1, again = {}, tries = 0, seen = 0, named = 0, saved = 0 }
  local d = dump
  Say(string.format("reading suffixes %.0f-%.0f on item %.0f\226\128\166", from, to, item), "reply") -- "…"
  if C_Item then
    Try(C_Item.RequestLoadItemDataByID, item)
  end
  local waited = 0
  local function WaitBase()
    if dump ~= d then
      return
    end
    if ItemNameLink(item) then
      DumpTick()
    elseif waited >= DUMP_BASE_WAIT then
      EndDump(string.format("suffix dump: item %.0f never loaded; is it a real item id?", item))
    else
      waited = waited + 1
      Later(0.5, WaitBase)
    end
  end
  WaitBase()
end

-- Reads auction `index` (0-based). False when its item isn't loaded yet.
local function ReadAuction(r, index)
  local api = r.api
  local _, _, count, _, _, _, _, _, _, buyout, _, _, _, _, _, _, itemID, hasAllInfo = api.GetReplicateItemInfo(index)
  itemID = tonumber(Plain(itemID))
  if Plain(hasAllInfo) == false then
    if itemID and not r.requested[itemID] and C_Item then
      r.requested[itemID] = true
      Try(C_Item.RequestLoadItemDataByID, itemID)
    end
    return false
  end
  if not itemID then
    return true
  end
  r.auctions = r.auctions + 1
  count = tonumber(Plain(count)) or 0
  buyout = tonumber(Plain(buyout)) or 0
  if buyout <= 0 then
    r.noBuyout = r.noBuyout + 1
    return true
  end
  if count <= 0 then
    count = 1
  end
  local link = api.GetReplicateItemLink and Plain(api.GetReplicateItemLink(index))
  local key = WFM.VariantKey(itemID, link)
  r.agg:Add(key, KindOf(r, itemID), math.floor(buyout / count + 0.5), count)
  NoteSuffixOf(itemID, key, link)
  if not (session.sampleBonus and session.sampleSuffix) then
    NoteSample(link, key)
  end
  return true
end

-- Reads one auction; an error is kept for /wf and the auction counts as not loaded.
local function ReadSafely(r, index)
  local ok, done = pcall(ReadAuction, r, index)
  if not ok then
    session.readError = session.readError or tostring(done)
    return false
  end
  return done
end

-- Auctions seen but not loaded: the ones waiting for the next pass plus this pass's rest.
local function Unloaded(r)
  return #r.still + (#r.pending - r.cursor + 1)
end

-- Auctions waiting for item info once the first pass is over (nil before).
local function Waiting(r)
  if r.next >= r.total then
    return Unloaded(r)
  end
  return nil
end

-- At most this many auctions may stay unloaded in a finished scan.
local function Allowed(r)
  return math.max(50, math.floor(r.total * 0.01))
end

local function Finish(ahStillOpen)
  local r = read
  read = nil
  sendAnyway = false
  reader:SetScript("OnUpdate", nil)
  local unloaded = Unloaded(r)
  local done = r.next - unloaded
  local finished = ahStillOpen and r.next >= r.total and unloaded <= Allowed(r)
  local rec = r.record
  rec.endedAt = ServerTime()
  rec.finished = finished
  rec.auctions = r.auctions
  rec.unloaded = unloaded
  -- An unfinished scan is never imported: its item data would only fill the file.
  rec.data = finished and r.agg:Encode() or ""
  local scans = db.scans
  scans[#scans + 1] = rec
  WFM.TrimScans(scans, db.settings.keep)
  session.unsent = session.unsent + 1
  local seconds = GetTime() - r.clock
  session.lastRead = {
    total = r.total, noBuyout = r.noBuyout, seconds = seconds,
    firstPassUnloaded = r.firstPassUnloaded or 0,
    loadSeconds = r.loadStart and (GetTime() - r.loadStart) or 0,
  }
  if finished then
    local items = 0
    for _ in pairs(r.agg.items) do
      items = items + 1
    end
    Say(string.format("scanned %s items / %s auctions in %.1f s. /wf send to update Claude",
      Num(items), Num(rec.auctions), seconds))
  elseif ahStillOpen then
    Say(string.format("scan stopped: the game didn't send item info for %s of %s auctions, so it won't be sent. The next scan is faster (the items are cached now)",
      Num(unloaded), Num(r.total)))
  else
    Say(string.format("the auction house closed while reading (%s/%s); this scan won't be sent", Num(done), Num(r.total)))
  end
  Changed()
end

-- One frame's work: first a pass over the whole copy, then passes over the unloaded ones.
local function Step()
  local r = read
  if not r then
    reader:SetScript("OnUpdate", nil)
    return
  end
  if not ahOpen then
    Finish(false)
    return
  end
  if r.next < r.total then
    local last = math.min(r.total - 1, r.next + CHUNK - 1)
    for index = r.next, last do
      if not ReadSafely(r, index) then
        r.pending[#r.pending + 1] = index
      end
    end
    r.next = last + 1
    if r.next >= r.total then
      local now = GetTime()
      r.loadStart, r.progressAt, r.requestedAt = now, now, now
      r.retryAt = now + RETRY_EVERY
      r.noteAt = now + NOTE_EVERY
      r.firstPassUnloaded = Unloaded(r)
      if r.firstPassUnloaded > Allowed(r) then
        Say(string.format("read %s auctions; waiting for the game to send item info for %s more (up to 3 min, keep the auction house open)",
          Num(r.next - r.firstPassUnloaded), Num(r.firstPassUnloaded)))
      end
      Changed()
    end
    return
  end
  local now = GetTime()
  if WFM.LoadWait({ unloaded = Unloaded(r), startedAt = r.loadStart, progressAt = r.progressAt }, now) ~= "wait" then
    Finish(true)
    return
  end
  if now >= r.noteAt then
    r.noteAt = now + NOTE_EVERY
    Say(string.format("still loading item info: %s auctions left", Num(Unloaded(r))), "progress")
  end
  if r.cursor == 1 then
    if now < r.retryAt then
      return
    end
    -- The game may drop item requests: after a quiet spell, ask again for what's still missing.
    if now - r.progressAt >= RE_REQUEST and now - r.requestedAt >= RE_REQUEST then
      r.requested, r.requestedAt = {}, now
    end
  end
  local last = math.min(#r.pending, r.cursor + CHUNK - 1)
  for i = r.cursor, last do
    local index = r.pending[i]
    if ReadSafely(r, index) then
      r.progressAt = now
    else
      r.still[#r.still + 1] = index
    end
  end
  r.cursor = last + 1
  if r.cursor > #r.pending then
    r.pending, r.still, r.cursor = r.still, {}, 1
    r.retryAt = GetTime() + RETRY_EVERY
  end
end

-- Starts reading the game's copy; false when there is nothing to read.
local function StartRead()
  local api = C_AuctionHouse
  if not (api and api.GetNumReplicateItems and api.GetReplicateItemInfo) then
    Say("this game has no C_AuctionHouse.GetNumReplicateItems/GetReplicateItemInfo; can't read the scan")
    return false
  end
  local ok, total = pcall(api.GetNumReplicateItems)
  total = ok and tonumber(Plain(total)) or 0
  if total <= 0 then
    Say("the game's copy of the auction house is empty; nothing to read")
    return false
  end
  local record = NewRecord(ServerTime())
  if record.ahFaction ~= "Alliance" and record.ahFaction ~= "Horde" and record.ahFaction ~= "Neutral" then
    Say("couldn't tell which auction house this is; scan not saved")
    return false
  end
  read = {
    api = api, total = total, record = record, agg = WFM.NewAggregator(),
    next = 0,            -- next 0-based index of the first pass
    pending = {},        -- indexes not loaded yet (this pass)
    still = {},          -- indexes still not loaded (for the next pass)
    cursor = 1,          -- position in pending
    kinds = {}, requested = {},
    auctions = 0, noBuyout = 0,
    clock = GetTime(),
  }
  sendAnyway = false
  Say(string.format("scanning the %s AH: %s auctions\226\128\166 (keep it open until \"scanned\")", -- "…"
    record.ahFaction, Num(total)))
  reader:SetScript("OnUpdate", Step)
  return true
end

---------------------------------------------------------------- asking for a scan

-- Seconds until the game gives the next copy, counted from the last copy seen (0 when unknown).
local function CooldownLeft()
  if not db.lastCopy then
    return 0
  end
  return math.max(0, db.lastCopy + COOLDOWN - time())
end

local function AskForCopy()
  local api = C_AuctionHouse
  if not (api and api.ReplicateItems) then
    Say("this game has no C_AuctionHouse.ReplicateItems; can't scan", "reply")
    return
  end
  local ok, err = pcall(api.ReplicateItems)
  if not ok then
    Say("asking for a scan failed: " .. tostring(err), "reply")
    return
  end
  askToken = askToken + 1
  local token = askToken
  ask = { token = token }
  session.lastAsk = "waiting"
  Later(ASK_WAIT, function()
    if not (ask and ask.token == token) then
      return
    end
    ask = nil
    session.lastAsk = "no answer"
    -- Without a copy seen, the wait is unknown: say the game's limit.
    local left = CooldownLeft()
    local minutes = left > 0 and math.ceil(left / 60) or COOLDOWN / 60
    Say(string.format("the game said not now; next full scan allowed in %.0f min", minutes), "reply")
  end)
end

local function OnCopy()
  -- The game answered whatever was pending, even when this is a repeat or a read is under way.
  local ours = ask ~= nil
  ask = nil
  if ours then
    session.lastAsk = "answered"
  end
  if read then
    return -- one read at a time
  end
  local now = time()
  if session.readAt and now - session.readAt < SAME_COPY then
    return -- the copy just read, announced again
  end
  db.lastCopy = now
  if not ours then
    if not db.settings.passive then
      session.lastAsk = "another addon's copy (ignored)"
      return
    end
    session.lastAsk = "another addon's copy"
  end
  if ahOpen and StartRead() then
    session.readAt = now
  end
end

local showToken = 0

-- The full scan only runs on request (/wf scan or its button); our cheapest scan may start on open.
local function OnShow()
  ahOpen = true
  otherQuerySeen = false
  resultsKnown = false -- until this visit's first UPDATED, the newest query says whose results these are
  showToken = showToken + 1
  local token = showToken
  Changed()
  if not db.settings.cheapOnOpen then
    return
  end
  Later(CHEAP_ON_OPEN, function()
    -- Not after any query we didn't send (the user's search, another addon's sniff): our blank
    -- query would replace its results. The AH UI sends none on open. Nor during a full-scan read.
    if token == showToken and ahOpen and db.settings.cheapOnOpen and not cheap and not read and not otherQuerySeen then
      StartCheap()
    end
  end)
end

local function OnClosed()
  ahOpen = false
  if cheap then
    EndCheap("cheapest scan stopped: the auction house closed; the prices read so far are kept")
  end
  CloseCapture()
  if read then
    Finish(false) -- tells the panel
  else
    Changed()
  end
end

---------------------------------------------------------------- /wf

local function Ago(t)
  local s = math.max(0, time() - t)
  if s < 120 then
    return string.format("%.0f s ago", s)
  end
  return string.format("%.0f min ago", math.floor(s / 60))
end

local function MinSec(s)
  return string.format("%.0f min %.0f s", math.floor(s / 60), s % 60)
end

local function Escaped(link)
  return (string.gsub(link, "|", "||"))
end

-- The status block: one string per line, shown by /wf and on the options panel.
local function StatusLines()
  local lines = {}
  local function Add(msg)
    lines[#lines + 1] = msg
  end
  local scans = db.scans
  local last = scans[#scans]
  if last then
    local data = last.data or ""
    local items = data == "" and 0 or Count(data, ";") + 1
    local commodities = Count(data, "|c|")
    Add(string.format("last scan %s (%s): %s, %s items / %s auctions, %s commodity-flagged, %s unloaded, data %.0f KB, read %.0f s",
      date("%H:%M:%S", last.startedAt), Ago(last.startedAt), last.finished and "finished" or "NOT finished",
      Num(items), Num(last.auctions or 0), Num(commodities), Num(last.unloaded or 0), #data / 1024,
      (last.endedAt or 0) - (last.startedAt or 0)))
    Add(string.format("  ruleset %s, region %s, AH %s (player %s), map %.0f %s / %s, by %s",
      tostring(last.ruleset), tostring(last.region), tostring(last.ahFaction), tostring(last.playerFaction),
      last.mapID or 0, tostring(last.zone), tostring(last.subzone), tostring(last.character)))
  else
    Add("no scan yet: open the auction house, or /wf scan there")
  end
  Add(string.format("unsent scans %.0f (kept %.0f of %.0f) · next full scan allowed in %s · last ask: %s",
    math.min(session.unsent, #scans), #scans, db.settings.keep, MinSec(CooldownLeft()), session.lastAsk))
  if read then
    local waiting = Waiting(read)
    Add(string.format("reading now: %s/%s%s", Num(read.next), Num(read.total),
      waiting and string.format(", loading item info for %s", Num(waiting)) or ""))
  end
  local lr = session.lastRead
  if lr then
    Add(string.format("this session's last read: %s in the game's copy, %s without buyout, %.1f s (%s needed item info, waited %.0f s)",
      Num(lr.total), Num(lr.noBuyout), lr.seconds, Num(lr.firstPassUnloaded), lr.loadSeconds))
  end
  local label, source, rules = Ruleset()
  local parts = {}
  for i = 1, #RULES do
    local on = rules and rules[RULES[i]]
    parts[i] = RULES[i] .. "=" .. (on == nil and "?" or tostring(on))
  end
  local mapID, zone, subzone = Location()
  Add(string.format("now: ruleset %s (%s: %s), region %s, AH here %s, map %.0f %s / %s, interface %.0f, addon %s",
    label, source, table.concat(parts, " "), Region(), AHFaction(mapID, zone, subzone), mapID, zone, subzone,
    Interface(), AddonVersion()))
  local api = C_AuctionHouse
  Add(string.format("APIs: ReplicateItems %s, GetNumReplicateItems %s, GetReplicateItemInfo %s, GetReplicateItemLink %s, GetItemCommodityStatus %s, C_GameRules.IsGameRuleActive %s, IsRuleActive %s, C_Map.GetBestMapForUnit %s",
    Has(api, "ReplicateItems"), Has(api, "GetNumReplicateItems"), Has(api, "GetReplicateItemInfo"),
    Has(api, "GetReplicateItemLink"), Has(api, "GetItemCommodityStatus"), Has(C_GameRules, "IsGameRuleActive"),
    type(IsRuleActive) == "function" and "yes" or "no", Has(C_Map, "GetBestMapForUnit")))
  if #session.missingEvents > 0 then
    Add("events the game doesn't know: " .. table.concat(session.missingEvents, ", "))
  end
  if session.commodityError then
    Add("GetItemCommodityStatus(itemID) failed: " .. session.commodityError)
  end
  if session.readError then
    Add("reading an auction failed: " .. session.readError)
  end
  local suffixes, named = SuffixCount()
  Add(string.format("suffix table: %s gear versions, %s with a name%s (/wf suffixes reads more)", Num(suffixes), Num(named),
    dump and string.format("; reading %s/%s now", Num(dump.cursor - 1), Num(#dump.ids)) or ""))
  if suffixError then
    Add("reading a suffix failed: " .. suffixError)
  end
  if session.sampleBonus then
    Add("sample with bonus ids: " .. Escaped(session.sampleBonus.link) .. " -> " .. session.sampleBonus.key)
  end
  if session.sampleSuffix then
    Add("sample with a suffix id: " .. Escaped(session.sampleSuffix.link) .. " -> " .. session.sampleSuffix.key)
  end
  return lines
end

local function Status()
  for _, line in ipairs(StatusLines()) do
    Say(line, "reply")
  end
end

-- The full scan: asks the game for its copy (once per 15 minutes, shared with other addons).
local function FullScan()
  if read then
    Say(string.format("already reading a scan (%s/%s)", Num(read.next), Num(read.total)), "reply")
  elseif not ahOpen then
    Say("open the auction house first", "reply")
  elseif ask then
    Say("already asked; waiting for the game", "reply")
  else
    AskForCopy()
  end
end

local function Debug()
  local c = capture
  Say(string.format("hook calls %.0f (blank %.0f, own %.0f)%s; browse events: UPDATED %.0f, ADDED %.0f",
    session.hookCalls, session.hookBlank, session.hookOwn,
    session.hookError and (", hook error: " .. session.hookError) or "", session.updated, session.added), "reply")
  if c then
    local cov = (c.fullAt and c.fullBlank) and "full" or "partial"
    Say(string.format("open capture: %s items, %s%s", Num(c:Count()), cov,
      c.fullAt and (" (full read by " .. tostring(c.fullSource) .. ", blank " .. tostring(c.fullBlank) .. ")") or ""), "reply")
  else
    Say("no open capture", "reply")
  end
  if #session.sampleRows == 0 then
    Say("no browse rows seen yet", "reply")
  end
  for i = 1, #session.sampleRows do
    Say("row " .. i .. ": " .. session.sampleRows[i], "reply")
  end
  Say("itemSuffix ever non-zero: " .. (session.suffixSeen and "yes" or "no"), "reply")
  if session.captureError then
    Say("recording failed: " .. session.captureError, "reply")
  end
end

local function Send()
  CloseCapture()
  if read and not sendAnyway then
    sendAnyway = true
    Say(string.format("still reading a scan (%s/%s): wait for the \"scanned\" line, or /wf send again to reload now",
      Num(read.next), Num(read.total)), "reply")
    return
  end
  ReloadUI()
end

-- The minimap button's send: does nothing when nothing is unsent, and warns once while a scan is
-- being read (our cheapest scan or a full-scan read). /wf send (Send above) keeps reloading regardless.
local function GuardedSend()
  -- An open capture with rows counts as unsent, but isn't closed until we know we're sending
  -- (a warning must not cut our own cheapest scan's capture in two).
  local openRows = (capture and capture:Count() > 0) and 1 or 0
  local verdict = WFM.SendGuard({ unsent = WFM.UnsentCount() + openRows, reading = (read or cheap) and true or false,
    warned = sendAnyway })
  if verdict ~= "warn" then
    CloseCapture()
  end
  if verdict == "nothing" then
    Say("nothing new to send", "reply")
  elseif verdict == "warn" then
    sendAnyway = true
    if read then
      Say(string.format("still reading a scan (%s/%s): wait for the \"scanned\" line, or send again to reload now",
        Num(read.next), Num(read.total)), "reply")
    else
      Say("our cheapest scan is still running: wait for its \"cheapest prices\" line, or send again to reload now", "reply")
    end
  else
    ReloadUI()
  end
end

-- The cheapest-prices capture for the status lines (the open capture counts while one is open), or nil.
local function CaptureInfo()
  local open, saved = capture, lastCapture
  if open and open:Count() > 0 then
    return { open = true, items = open:Count(), coverage = (open.fullAt and open.fullBlank) and "full" or "partial",
      fullSource = open.fullSource }
  elseif saved then
    return { endedAt = saved.endedAt, items = saved.items, coverage = saved.coverage, fullSource = saved.fullSource }
  end
  return nil
end
-- What the options panel calls.
WFM.StatusLines = StatusLines
-- The compact block on the options panel (/wf prints the full StatusLines).
function WFM.PanelStatusLines()
  local scans = db.scans
  return WFM.PanelStatus({
    last = scans[#scans],
    capture = CaptureInfo(),
    now = time(),
    unsent = math.min(session.unsent, #scans),
    cooldownLeft = CooldownLeft(),
    reading = read and { next = read.next, total = read.total, waiting = Waiting(read) } or nil,
  })
end
-- The WF window's status lines.
function WFM.WindowStatusLines()
  local scans = db.scans
  local last = scans[#scans]
  local saved = lastCapture
  local cap = CaptureInfo()
  local faction = saved and saved.ahFaction or last and last.ahFaction
  if ahOpen then
    faction = AHFaction(Location())
  end
  return WFM.WindowLines({
    ahFaction = faction,
    capture = cap,
    now = time(),
    lastFullAt = last and last.startedAt or nil,
    cooldownLeft = CooldownLeft(),
    unsent = WFM.UnsentCount(),
    cheapScan = WFM.CheapScanState(),
    fullReading = read and { next = read.next, total = read.total, waiting = Waiting(read) } or nil,
    inventory = db.settings.recordInventory and WFM.InventoryAges and WFM.InventoryAges() or nil,
  })
end
WFM.FullScan = FullScan
WFM.FullCooldownLeft = function()
  return db and CooldownLeft() or 0
end
WFM.CheapScan = CheapScan
-- nil, or { pages, items, startedAt } while our cheapest scan runs.
function WFM.CheapScanState()
  if not cheap then
    return nil
  end
  return { pages = cheap.step.pages, items = cheap.items, startedAt = cheap.startedAt }
end
WFM.Send = Send
WFM.GuardedSend = GuardedSend
function WFM.AHOpen()
  return ahOpen
end

SLASH_WOWFOREVERMCP1 = "/wf"
SlashCmdList["WOWFOREVERMCP"] = function(msg)
  if not db then
    Say("not loaded yet", "reply")
    return
  end
  local cmd = string.lower(string.match(msg or "", "^%s*(%S*)") or "")
  if cmd == "" then
    if WFM.ToggleWindow then
      WFM.ToggleWindow()
    else
      Status()
    end
  elseif cmd == "status" then
    Status()
  elseif cmd == "scan" then
    FullScan()
  elseif cmd == "cheap" then
    CheapScan()
  elseif cmd == "send" then
    Send()
  elseif cmd == "debug" then
    Debug()
  elseif cmd == "spike" then
    if WFM.Spike then
      WFM.Spike(string.match(msg or "", "^%s*%S+%s*(.*)$") or "")
    else
      Say("the spike diagnostics aren't available", "reply")
    end
  elseif cmd == "bags" then
    if WFM.BagsCommand then
      WFM.BagsCommand()
    else
      Say("the bags diagnostics aren't available", "reply")
    end
  elseif cmd == "suffixes" then
    DumpSuffixes(string.match(msg or "", "^%s*%S+%s*(.*)$") or "")
  elseif cmd == "options" then
    if WFM.OpenOptions then
      WFM.OpenOptions()
    else
      Say("the options panel isn't available", "reply")
    end
  else
    Say("/wf (the window), /wf status, /wf cheap (cheapest scan: start or stop), /wf scan (full scan), /wf send (save and reload, so Claude gets it), /wf suffixes [from-to] [item id] (read gear suffix names), /wf bags (what the bag and bank record saw), /wf debug (what the search hook saw), /wf spike (read-only diagnostics), /wf options", "reply")
  end
end

---------------------------------------------------------------- events

local events = CreateFrame("Frame")
local handlers = {
  AUCTION_HOUSE_SHOW = OnShow,
  AUCTION_HOUSE_CLOSED = OnClosed,
  REPLICATE_ITEM_LIST_UPDATE = OnCopy,
  AUCTION_HOUSE_BROWSE_RESULTS_UPDATED = OnBrowseUpdated,
  AUCTION_HOUSE_BROWSE_RESULTS_ADDED = OnBrowseAdded,
  PLAYER_LOGOUT = CloseCapture,
}

events:RegisterEvent("ADDON_LOADED")
for name in pairs(handlers) do
  -- An event this client doesn't know is an error: note it for /wf instead.
  if not pcall(events.RegisterEvent, events, name) then
    session.missingEvents[#session.missingEvents + 1] = name
  end
end

InstallHook()

events:SetScript("OnEvent", function(_, event, arg1)
  if event == "ADDON_LOADED" then
    if arg1 ~= ADDON then
      return
    end
    events:UnregisterEvent("ADDON_LOADED")
    WOWFOREVERMCP_DB = WFM.UpgradeDB(WOWFOREVERMCP_DB)
    db = WOWFOREVERMCP_DB
    db.version = DB_VERSION
    if #session.missingEvents > 0 then
      Say("this game doesn't know " .. table.concat(session.missingEvents, ", ") .. "; scans may not work (see /wf)")
    end
    return
  end
  if db and handlers[event] then
    handlers[event](arg1)
  end
end)
