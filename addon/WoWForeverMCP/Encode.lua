-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- Builds the compact scan string stored in WOWFOREVERMCP_DB.
--   scan  = item { ";" item }          items sorted by itemKey
--   item  = itemKey "|" kind "|" step { "," step }   steps ascending by price
--   step  = price ":" quantity ":" listings
WFM = WFM or {}

-- "%.0f", not "%d": WoW's Lua 5.1 may pass %d through a 32-bit long and wrap prices above
-- 2^31 copper. "%.0f" prints the same digits for whole numbers in Lua 5.1 and 5.3.
local function int(n)
  return string.format("%.0f", n)
end

-- "<id>" or "<id>:<bonus ids sorted numerically, joined by '.'>".
-- Link item string: item:id:enchant:g1:g2:g3:g4:suffix:unique:level:spec:upgrade:context:numBonus:b1..bN
function WFM.VariantKey(itemId, link)
  local key = int(itemId)
  local str = type(link) == "string" and string.match(link, "item:([%-%d:]*)") or nil
  if not str then return key end
  local fields = {}
  for field in string.gmatch(str .. ":", "([^:]*):") do
    fields[#fields + 1] = field
  end
  -- fields[1] = id, so numBonus is field 13 and bonus ids start at 14
  local numBonus = tonumber(fields[13]) or 0
  if numBonus <= 0 then return key end
  local bonus = {}
  for i = 1, numBonus do
    local b = tonumber(fields[13 + i])
    if b then bonus[#bonus + 1] = b end
  end
  if #bonus == 0 then return key end
  table.sort(bonus)
  for i = 1, #bonus do bonus[i] = int(bonus[i]) end
  return key .. ":" .. table.concat(bonus, ".")
end

---------------------------------------------------------------- suffix names (WOWFOREVERMCP_DB.suffixes)
-- suffixes["<bonus ids as in a variant key>"] = { name = "of the Defender", item = <item id the stats
-- were read on>, stats = { ["Stamina"] = 5, ... } }. The name is the same on every item; the stat
-- amounts depend on the item (level, slot).

-- The bonus part of a variant key: "2077:12701.12742" -> "12701.12742"; nil for a base key.
function WFM.BonusPart(key)
  if type(key) ~= "string" then return nil end
  return string.match(key, "^%d+:([%d%.]+)$")
end

-- The name shown in a hyperlink: "|cff1eff00|Hitem:...|h[Name]|h|r" -> "Name" (nil without one).
function WFM.LinkName(link)
  if type(link) ~= "string" then return nil end
  return string.match(link, "|h%[(.-)%]|h")
end

-- What a version's full name adds to the base name: "of the Defender"; "" when the names are the
-- same; nil when the full name doesn't start with the base name.
function WFM.SuffixOf(full, base)
  if type(full) ~= "string" or type(base) ~= "string" or base == "" then return nil end
  if full == base then return "" end
  if string.sub(full, 1, #base + 1) == base .. " " then
    return string.sub(full, #base + 2)
  end
  return nil
end

-- The stats a version adds: with[k] - base[k] where that isn't 0. `name(k)` gives the stat's
-- readable name (default: k). Either table may be nil.
function WFM.StatDiff(with, base, name)
  local out = {}
  with = type(with) == "table" and with or {}
  base = type(base) == "table" and base or {}
  for k, v in pairs(with) do
    local d = (tonumber(v) or 0) - (tonumber(base[k]) or 0)
    if d ~= 0 then out[name and name(k) or k] = d end
  end
  return out
end

-- An item string for item `id` with these bonus ids, for loading a version we haven't seen:
-- item:id + 11 empty fields (enchant .. context) + numBonus + bonus ids.
function WFM.BonusItemString(id, bonuses)
  local parts = {}
  for i = 1, #bonuses do parts[i] = int(bonuses[i]) end
  return "item:" .. int(id) .. string.rep(":", 11) .. ":" .. int(#parts) ..
    (#parts > 0 and ":" .. table.concat(parts, ":") or "")
end

-- Saves an entry in the suffix table unless it adds nothing: a new bonus set is saved when it has
-- a name or stats; a known one is replaced only when it had no name and this one has. True if saved.
function WFM.NoteSuffix(t, bonus, entry)
  local hasStats = next(entry.stats or {}) ~= nil
  local name = entry.name or ""
  local old = t[bonus]
  if old then
    if (old.name or "") ~= "" or name == "" then return false end
  elseif name == "" and not hasStats then
    return false
  end
  t[bonus] = { name = name, item = entry.item, stats = entry.stats or {} }
  return true
end

-- "12700-12800" -> 12700, 12800; nil for anything else or a range over `max` ids.
function WFM.ParseRange(s, max)
  local a, b = string.match(s or "", "^(%d+)%-(%d+)$")
  a, b = tonumber(a), tonumber(b)
  if not a or not b or b < a or b - a + 1 > max then return nil end
  return a, b
end

local Aggregator = {}
Aggregator.__index = Aggregator

function WFM.NewAggregator()
  return setmetatable({ items = {} }, Aggregator)
end

-- kind: "c" commodity, "i" item, "?" unknown
function Aggregator:Add(key, kind, unitPrice, quantity)
  local item = self.items[key]
  if not item then
    item = { kind = kind, steps = {} }
    self.items[key] = item
  elseif item.kind ~= kind then
    item.kind = "?"
  end
  local step = item.steps[unitPrice]
  if not step then
    step = { quantity = 0, listings = 0 }
    item.steps[unitPrice] = step
  end
  step.quantity = step.quantity + quantity
  step.listings = step.listings + 1
end

function Aggregator:Encode()
  local keys = {}
  for key in pairs(self.items) do keys[#keys + 1] = key end
  table.sort(keys)
  local out = {}
  for i = 1, #keys do
    local item = self.items[keys[i]]
    local prices = {}
    for price in pairs(item.steps) do prices[#prices + 1] = price end
    table.sort(prices)
    local steps = {}
    for j = 1, #prices do
      local s = item.steps[prices[j]]
      steps[j] = int(prices[j]) .. ":" .. int(s.quantity) .. ":" .. int(s.listings)
    end
    out[i] = keys[i] .. "|" .. item.kind .. "|" .. table.concat(steps, ",")
  end
  return table.concat(out, ";")
end
