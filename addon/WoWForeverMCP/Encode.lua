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
