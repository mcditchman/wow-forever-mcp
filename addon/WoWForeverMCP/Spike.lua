-- /wf spike: read-only diagnostics for AH mail, post hooks, owned auctions and the character surname.
-- It only observes (hooksecurefunc, events, getters); it never takes mail or sends a query.
-- Every line is also saved in WOWFOREVERMCP_DB.spike = { at, lines } (400 lines at most).
-- Lua 5.1: no goto, no //, numbers printed with %.0f.
WFM = WFM or {}

local MAX_LINES = 400

local function Plain(v)
  if issecretvalue and issecretvalue(v) then
    return nil
  end
  return v
end

local function Try(fn, ...)
  if type(fn) ~= "function" then
    return false, "missing"
  end
  return pcall(fn, ...)
end

local function int(n)
  return string.format("%.0f", n)
end

-- One value as text; never errors.
local function Str(v)
  v = Plain(v)
  if v == nil then
    return "nil"
  end
  local t = type(v)
  if t == "number" then
    if v == math.floor(v) then
      return int(v)
    end
    return string.format("%.4f", v)
  elseif t == "string" or t == "boolean" then
    return tostring(v)
  end
  return "<" .. t .. ">"
end

local counters = { posts = 0, created = 0, owned = 0, inbox = 0 }
local mailOpen = false

local function Out(text)
  print("|cff7fbfff[wf spike]|r " .. text)
  local db = WOWFOREVERMCP_DB
  if type(db) ~= "table" then
    return
  end
  if type(db.spike) ~= "table" or type(db.spike.lines) ~= "table" then
    db.spike = { at = time(), lines = {} }
  end
  local lines = db.spike.lines
  lines[#lines + 1] = date("%H:%M:%S") .. " " .. text
  while #lines > MAX_LINES do
    table.remove(lines, 1)
  end
end

-- "a, b, c" from a return list.
local function Join(...)
  local parts = {}
  for i = 1, select("#", ...) do
    parts[#parts + 1] = Str((select(i, ...)))
  end
  return table.concat(parts, ", ")
end

local function Types(...)
  local parts = {}
  for i = 1, select("#", ...) do
    local v = Plain((select(i, ...)))
    parts[#parts + 1] = type(v)
  end
  return table.concat(parts, ",")
end

-- A table as key=value pairs, itemKey through WFM.RawKey.
local function Fields(t)
  t = Plain(t)
  if type(t) ~= "table" then
    return Str(t)
  end
  local keys = {}
  for k in pairs(t) do
    keys[#keys + 1] = tostring(k)
  end
  table.sort(keys)
  local parts = {}
  for _, k in ipairs(keys) do
    local v = t[k]
    if k == "itemKey" then
      parts[#parts + 1] = "itemKey=" .. tostring(WFM.RawKey and WFM.RawKey(v))
    else
      parts[#parts + 1] = k .. "=" .. Str(v)
    end
  end
  return table.concat(parts, " ")
end

---------------------------------------------------------------- post hooks

local function LocInfo(loc)
  local ok, exists = Try(C_Item and C_Item.DoesItemExist, loc)
  local ok2, link = Try(C_Item and C_Item.GetItemLink, loc)
  local ok3, key = Try(C_AuctionHouse and C_AuctionHouse.GetItemKeyFromItem, loc)
  return "exists=" .. (ok and Str(exists) or "err")
    .. " link=" .. (ok2 and Str(link) or "err")
    .. " key=" .. (ok3 and tostring(WFM.RawKey and WFM.RawKey(Plain(key))) or "err")
end

local function OnPostItem(loc, duration, quantity, bid, buyout)
  counters.posts = counters.posts + 1
  local text = "PostItem types=" .. Types(loc, duration, quantity, bid, buyout) .. " " .. LocInfo(loc)
  local ok, dep = Try(C_AuctionHouse and C_AuctionHouse.CalculateItemDeposit, loc, duration, quantity)
  text = text .. " deposit=" .. (ok and Str(dep) or "err")
    .. " duration=" .. Str(duration) .. " quantity=" .. Str(quantity)
    .. " bid=" .. Str(bid) .. " buyout=" .. Str(buyout)
  Out(text)
end

local function OnPostCommodity(loc, duration, quantity, unitPrice)
  counters.posts = counters.posts + 1
  local text = "PostCommodity types=" .. Types(loc, duration, quantity, unitPrice) .. " " .. LocInfo(loc)
  local itemID
  local ok1, link = Try(C_Item and C_Item.GetItemLink, loc)
  link = ok1 and Plain(link)
  if type(link) == "string" then
    itemID = tonumber(string.match(link, "item:(%d+)"))
  end
  local ok, dep = Try(C_AuctionHouse and C_AuctionHouse.CalculateCommodityDeposit, itemID, duration, quantity)
  text = text .. " itemID=" .. Str(itemID) .. " deposit=" .. (ok and Str(dep) or "err")
    .. " duration=" .. Str(duration) .. " quantity=" .. Str(quantity) .. " unitPrice=" .. Str(unitPrice)
  Out(text)
end

local function Hook(name, fn)
  local api = C_AuctionHouse
  if type(api) ~= "table" or type(api[name]) ~= "function" then
    return
  end
  pcall(hooksecurefunc, api, name, function(...)
    local ok, err = pcall(fn, ...)
    if not ok then
      Out(name .. " hook error: " .. tostring(err))
    end
  end)
end

Hook("PostItem", OnPostItem)
Hook("PostCommodity", OnPostCommodity)

---------------------------------------------------------------- events

local handlers = {}
local lastInboxCount

handlers.AUCTION_HOUSE_AUCTION_CREATED = function(...)
  counters.created = counters.created + 1
  Out("AUCTION_HOUSE_AUCTION_CREATED args(" .. select("#", ...) .. ")=" .. Join(...))
end

handlers.OWNED_AUCTIONS_UPDATED = function(...)
  counters.owned = counters.owned + 1
  local api = C_AuctionHouse
  local ok, n = Try(api and api.GetNumOwnedAuctions)
  n = ok and tonumber(Plain(n)) or nil
  Out("OWNED_AUCTIONS_UPDATED args(" .. select("#", ...) .. ")=" .. Join(...) .. " count=" .. Str(n))
  for i = 1, math.min(n or 0, 3) do
    local ok2, info = Try(api.GetOwnedAuctionInfo, i)
    Out("  owned[" .. i .. "] " .. (ok2 and Fields(info) or "error"))
  end
end

handlers.MAIL_SHOW = function()
  mailOpen = true
end

handlers.MAIL_CLOSED = function()
  mailOpen = false
end

handlers.MAIL_INBOX_UPDATE = function()
  counters.inbox = counters.inbox + 1
  local ok, n = Try(GetInboxNumItems)
  local text = ok and Str(n) or "err"
  -- Only a changed count is logged; the counter above still counts every firing.
  if text ~= lastInboxCount then
    lastInboxCount = text
    Out("MAIL_INBOX_UPDATE count=" .. text)
  end
end

local frame = CreateFrame("Frame")
for name in pairs(handlers) do
  pcall(frame.RegisterEvent, frame, name)
end
frame:SetScript("OnEvent", function(_, event, ...)
  local fn = handlers[event]
  if fn then
    local ok, err = pcall(fn, ...)
    if not ok then
      Out(event .. " handler error: " .. tostring(err))
    end
  end
end)

---------------------------------------------------------------- /wf spike

-- Every return of GetInboxHeaderInfo; the fractional one (daysLeft) with 4 decimals.
local function HeaderText(idx)
  local r = { GetInboxHeaderInfo(idx) }
  local n = 0
  for j = 1, 20 do
    if r[j] ~= nil then
      n = j
    end
  end
  local parts = {}
  for j = 1, n do
    local v = Plain(r[j])
    if type(v) == "number" and v ~= math.floor(v) then
      parts[#parts + 1] = string.format("%.4f", v)
    else
      parts[#parts + 1] = Str(v)
    end
  end
  return table.concat(parts, " | ")
end

local function Mail()
  local ok, n = Try(GetInboxNumItems)
  n = ok and tonumber(Plain(n)) or 0
  Out("mailbox open, " .. int(n) .. " items")
  for i = 1, n do
    local okH, h = pcall(HeaderText, i)
    Out("  [" .. i .. "] header: " .. (okH and h or "error " .. tostring(h)))
    local okI, inv = pcall(function() return Join(GetInboxInvoiceInfo(i)) end)
    Out("  [" .. i .. "] invoice: " .. (okI and inv or "error " .. tostring(inv)))
    local okA, item = pcall(function() return Join(GetInboxItem(i, 1)) end)
    Out("  [" .. i .. "] item1: " .. (okA and item or "error " .. tostring(item)))
    local okL, link = pcall(function() return Str(GetInboxItemLink(i, 1)) end)
    Out("  [" .. i .. "] link1: " .. (okL and link or "error " .. tostring(link)))
  end
end

local SUBJECT_GLOBALS = {
  "AUCTION_SOLD_MAIL_SUBJECT", "AUCTION_WON_MAIL_SUBJECT", "AUCTION_EXPIRED_MAIL_SUBJECT",
  "AUCTION_REMOVED_MAIL_SUBJECT", "AUCTION_OUTBID_MAIL_SUBJECT", "AUCTION_INVOICE_MAIL_SUBJECT",
}

-- Adds the matching keys of one table to found, as "label.key(type)".
local function SurnameKeys(found, label, tbl)
  local ok = pcall(function()
    for k, v in pairs(tbl) do
      if type(k) == "string" and string.find(k, "[Ss]urname") then
        found[#found + 1] = label .. "." .. k .. "(" .. type(v) .. ")"
      end
    end
  end)
  if not ok then
    found[#found + 1] = label .. ".<scan error>"
  end
end

local function Probe(label, fn, ...)
  local r = { Try(fn, ...) }
  if not r[1] then
    Out(label .. " = error/missing")
  else
    Out(label .. " = " .. Join(unpack(r, 2, table.maxn(r))))
  end
end

local function Probes()
  Probe('UnitName("player")', UnitName, "player")
  Probe('UnitFullName("player")', UnitFullName, "player")
  Probe('GetUnitName("player", true)', GetUnitName, "player", true)
  Probe('UnitPVPName("player")', UnitPVPName, "player")
  local names = {}
  for k, v in pairs(_G) do
    if type(k) == "string" and string.sub(k, 1, 2) == "C_" and type(v) == "table" then
      names[#names + 1] = k
    end
  end
  table.sort(names)
  local found = {}
  for _, k in ipairs(names) do
    SurnameKeys(found, k, _G[k])
  end
  SurnameKeys(found, "_G", _G)
  table.sort(found)
  Out("surname keys (C_* tables and _G): " .. (#found > 0 and table.concat(found, ", ") or "none"))
end

function WFM.Spike(rest)
  local arg = string.lower(string.match(rest or "", "^%s*(%S*)") or "")
  if arg == "reset" then
    local db = WOWFOREVERMCP_DB
    if type(db) == "table" then
      db.spike = { at = time(), lines = {} }
    end
    print("|cff7fbfff[wf spike]|r saved lines cleared")
    return
  end
  local ok, err = pcall(function()
    Out("counters: posts=" .. int(counters.posts) .. " created=" .. int(counters.created)
      .. " owned=" .. int(counters.owned) .. " inbox=" .. int(counters.inbox) .. " mailOpen=" .. tostring(mailOpen))
    if mailOpen then
      Mail()
    else
      Out("mailbox closed (open it, then /wf spike, to read the mail)")
    end
    for _, g in ipairs(SUBJECT_GLOBALS) do
      Out(g .. " = " .. Str(_G[g]))
    end
    Probes()
  end)
  if not ok then
    Out("spike error: " .. tostring(err))
  end
end
