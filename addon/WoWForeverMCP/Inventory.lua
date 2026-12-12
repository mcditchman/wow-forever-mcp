-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- The inventory record's rules: container ids, snapshot encoding, one snapshot per character and location.
WFM = WFM or {}

-- g = the game's globals as fields (any may be nil). Returns { bags = { ids }, bank = { ids } }:
-- a reagent bag counts as a bag, the reagent bank (when the client has one) as bank.
function WFM.ContainerIDs(g)
  local backpack = g.BACKPACK_CONTAINER or 0
  local n = (g.NUM_BAG_SLOTS or 4) + (g.NUM_REAGENTBAG_SLOTS or 0)
  local bags, bank = { backpack }, { g.BANK_CONTAINER or -1 }
  for i = 1, n do
    bags[#bags + 1] = i
  end
  for i = n + 1, n + (g.NUM_BANKBAGSLOTS or 6) do
    bank[#bank + 1] = i
  end
  if type(g.REAGENTBANK_CONTAINER) == "number" then
    bank[#bank + 1] = g.REAGENTBANK_CONTAINER
  end
  return { bags = bags, bank = bank }
end

-- slots = list of { itemID, count, link } read from the containers; totalSlots = how many slots
-- the read covered. Returns "key|count;..." sorted by key, "" for empty containers, or nil when
-- nothing was readable (totalSlots <= 0), so a failed read never overwrites a saved snapshot.
function WFM.InventoryData(slots, totalSlots)
  if totalSlots <= 0 then
    return nil
  end
  local sums, keys = {}, {}
  for _, s in ipairs(slots) do
    if s.itemID and s.count and s.count >= 1 then
      local key = WFM.VariantKey(s.itemID, s.link)
      if not sums[key] then
        sums[key] = 0
        keys[#keys + 1] = key
      end
      sums[key] = sums[key] + s.count
    end
  end
  table.sort(keys)
  local parts = {}
  for i, key in ipairs(keys) do
    parts[i] = key .. "|" .. string.format("%.0f", sums[key])
  end
  return table.concat(parts, ";")
end

-- entry = { character, location, at, faction, region, ruleset, data }. Replaces the list's entry
-- for the same character and location (or appends). True when it is new or its data changed.
function WFM.PutInventory(list, entry)
  for i, e in ipairs(list) do
    if e.character == entry.character and e.location == entry.location then
      local changed = e.data ~= entry.data
      list[i] = entry
      return changed
    end
  end
  list[#list + 1] = entry
  return true
end
