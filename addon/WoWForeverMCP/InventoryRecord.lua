-- Records this character's bags and bank into WOWFOREVERMCP_DB.inventory (read-only: it only reads
-- container contents, never picks up, uses, splits or opens anything).
-- Bags are read at login, logout and 2 s after bag changes; the bank only while the bank window is open.
-- Lua 5.1: no goto, no //.
WFM = WFM or {}

local THROTTLE = 2 -- seconds between bag-change reads

local function Plain(v)
  if issecretvalue and issecretvalue(v) then
    return nil
  end
  return v
end

local function Num(v)
  v = Plain(v)
  if type(v) == "number" then
    return v
  end
  return nil
end

local function Str(v)
  v = Plain(v)
  if type(v) == "string" then
    return v
  end
  return nil
end

local bankOpen = false
local pending = false      -- a throttled read is already scheduled
local unsent = false       -- something changed since login
local lastError = nil
local missingEvents = {}
local api = nil            -- "C_Container" or "legacy"
local lastRead = {}        -- location -> { containers = { {id, slots} }, items = n }

local function Enabled()
  local db = WFM.DB and WFM.DB()
  if type(db) ~= "table" or type(db.settings) ~= "table" or not db.settings.recordInventory then
    return nil
  end
  if type(db.inventory) ~= "table" then
    db.inventory = {}
  end
  return db
end

local function SlotCount(bag)
  if C_Container and type(C_Container.GetContainerNumSlots) == "function" then
    return Num(C_Container.GetContainerNumSlots(bag)) or 0
  end
  if type(GetContainerNumSlots) == "function" then
    return Num(GetContainerNumSlots(bag)) or 0
  end
  return 0
end

-- { itemID, count, link } for one slot, or nil when it is empty or unreadable.
local function ReadSlot(bag, slot)
  if C_Container and type(C_Container.GetContainerItemInfo) == "function" then
    api = "C_Container"
    local info = Plain(C_Container.GetContainerItemInfo(bag, slot))
    if type(info) ~= "table" then
      return nil
    end
    local link = Str(info.hyperlink)
    local itemID = Num(info.itemID)
    if not itemID and link then
      itemID = tonumber(string.match(link, "item:(%d+)"))
    end
    return { itemID = itemID, count = Num(info.stackCount), link = link }
  end
  if type(GetContainerItemInfo) == "function" then
    api = "legacy"
    local _, count, _, _, _, _, link, _, _, itemID = GetContainerItemInfo(bag, slot)
    link = Str(link)
    itemID = Num(itemID)
    if not itemID and link then
      itemID = tonumber(string.match(link, "item:(%d+)"))
    end
    return { itemID = itemID, count = Num(count), link = link }
  end
  return nil
end

-- The snapshot text for a location, or nil when nothing was readable.
local function ReadLocation(location)
  local ids = WFM.ContainerIDs(_G)[location]
  local slots, total, containers = {}, 0, {}
  for _, bag in ipairs(ids) do
    local n = SlotCount(bag)
    containers[#containers + 1] = { id = bag, slots = n }
    total = total + n
    for slot = 1, n do
      local s = ReadSlot(bag, slot)
      if s then
        slots[#slots + 1] = s
      end
    end
  end
  local data = WFM.InventoryData(slots, total)
  local items = nil
  if data then
    items = 0
    if data ~= "" then
      local _, semis = string.gsub(data, ";", "")
      items = semis + 1
    end
  end
  -- Recorded on every attempt so /wf bags shows wrong container ids (0 slots) too.
  lastRead[location] = { containers = containers, items = items }
  return data
end

local function Save(location)
  local db = Enabled()
  if not db then
    return
  end
  if location == "bank" and not bankOpen then
    return
  end
  local data = ReadLocation(location)
  if not data then
    return
  end
  local meta = WFM.RecordMeta()
  if not meta.character or meta.character == "" then
    return
  end
  local entry = {
    character = meta.character,
    location = location,
    at = time(),
    faction = meta.playerFaction,
    region = meta.region,
    ruleset = meta.ruleset,
    data = data,
  }
  if WFM.PutInventory(db.inventory, entry) then
    unsent = true
    if WFM.OnWindowChanged then
      pcall(WFM.OnWindowChanged)
    end
  end
end

local function ReadAll()
  Save("bags")
  if bankOpen then
    Save("bank")
  end
end

-- One read 2 s after the first change; further changes inside that window add nothing.
local function Throttled()
  if pending then
    return
  end
  if not (C_Timer and C_Timer.After) then
    ReadAll()
    return
  end
  pending = true
  C_Timer.After(THROTTLE, function()
    pending = false
    local ok, err = pcall(ReadAll)
    if not ok then
      lastError = tostring(err)
    end
  end)
end

local handlers = {
  PLAYER_ENTERING_WORLD = function()
    Save("bags")
  end,
  PLAYER_LOGOUT = function()
    Save("bags")
  end,
  BAG_UPDATE_DELAYED = function()
    if bankOpen then
      ReadAll() -- no throttle: the bank may close within 2 s
    else
      Throttled()
    end
  end,
  BANKFRAME_OPENED = function()
    bankOpen = true
    ReadAll()
  end,
  BANKFRAME_CLOSED = function()
    bankOpen = false
  end,
  PLAYERBANKSLOTS_CHANGED = function()
    if bankOpen then
      ReadAll()
    end
  end,
}

local frame = CreateFrame("Frame")
for name in pairs(handlers) do
  if not pcall(frame.RegisterEvent, frame, name) then
    missingEvents[#missingEvents + 1] = name
  end
end
frame:SetScript("OnEvent", function(_, event)
  local h = handlers[event]
  if not h then
    return
  end
  local ok, err = pcall(h)
  if not ok then
    lastError = tostring(err)
  end
end)

function WFM.InventoryUnsent()
  return unsent
end

-- { bagsAt, bankAt } of this character's entries (nil when never saved).
function WFM.InventoryAges()
  local db = WFM.DB and WFM.DB()
  local ages = {}
  if type(db) ~= "table" or type(db.inventory) ~= "table" then
    return ages
  end
  local ok, meta = pcall(WFM.RecordMeta)
  if not ok or type(meta) ~= "table" then
    return ages
  end
  for _, e in ipairs(db.inventory) do
    if e.character == meta.character then
      if e.location == "bags" then
        ages.bagsAt = e.at
      elseif e.location == "bank" then
        ages.bankAt = e.at
      end
    end
  end
  return ages
end

local function Out(text)
  print("WF: " .. text)
end

function WFM.BagsCommand()
  local ok, err = pcall(function()
    local db = WFM.DB and WFM.DB()
    if db and db.settings and not db.settings.recordInventory then
      Out("bag and bank recording is off (/wf options)")
    end
    local ids = WFM.ContainerIDs(_G)
    for _, location in ipairs({ "bags", "bank" }) do
      local read = lastRead[location]
      local parts = {}
      for _, bag in ipairs(ids[location]) do
        local n = "?"
        if read then
          for _, c in ipairs(read.containers) do
            if c.id == bag then
              n = string.format("%.0f", c.slots)
            end
          end
        end
        parts[#parts + 1] = string.format("%.0f", bag) .. "=" .. n
      end
      local items = "not read this session"
      if read then
        items = read.items and (string.format("%.0f", read.items) .. " distinct items read") or "read attempted, no data returned"
      end
      Out(location .. ": containers " .. table.concat(parts, ", ") .. " (id=slots); " .. items)
    end
    local ages = WFM.InventoryAges()
    local now = time()
    local function Age(at)
      return at and WFM.WindowAge(now - at) or "not seen yet"
    end
    Out("saved: bags " .. Age(ages.bagsAt) .. ", bank " .. Age(ages.bankAt) .. (bankOpen and " (bank is open)" or ""))
    Out("read api: " .. (api or "none seen yet"))
    if #missingEvents > 0 then
      Out("events this game doesn't know: " .. table.concat(missingEvents, ", "))
    end
    Out("last error: " .. (lastError or "none"))
  end)
  if not ok then
    lastError = tostring(err)
    Out("last error: " .. lastError)
  end
end
