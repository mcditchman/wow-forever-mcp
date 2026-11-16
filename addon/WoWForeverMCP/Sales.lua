-- Pure Lua (5.1 in game, 5.3 in tests): no WoW API calls here.
-- The sales record's rules: mail kinds, one entry per mail matched by nearest time, retention.
WFM = WFM or {}

WFM.MAIL_DAYS = 30        -- how long the game keeps a mail
WFM.MAIL_MATCH_S = 300    -- a read mail matches a stored entry of its group within this many seconds
WFM.POST_KEEP = 172800    -- 48 h: sent posts older than this are dropped
WFM.MAIL_KEEP = 2678400   -- 31 days: sent mail older than this (by sent time) is dropped
WFM.POSTS_CAP = 500
WFM.MAIL_CAP = 1000
WFM.ATTACH_WINDOW = 10    -- seconds between a post and the auction id that follows it

local MAGIC = "[%^%$%(%)%%%.%[%]%*%+%-%?]"

-- A game format ("Auction won: %s") -> an anchored Lua pattern: literal text escaped, %s -> (.+),
-- %d -> (%d+). Positional forms like %1$s are accepted.
function WFM.FormatToPattern(fmt)
  local out, pos = { "^" }, 1
  while true do
    local s, e, _, kind = string.find(fmt, "%%(%d*%$?)([sd])", pos)
    if not s then
      break
    end
    out[#out + 1] = (string.gsub(string.sub(fmt, pos, s - 1), MAGIC, "%%%0"))
    out[#out + 1] = kind == "s" and "(.+)" or "(%d+)"
    pos = e + 1
  end
  out[#out + 1] = (string.gsub(string.sub(fmt, pos), MAGIC, "%%%0"))
  out[#out + 1] = "$"
  return table.concat(out)
end

local KINDS = {
  { key = "sold", kind = "sold" },
  { key = "won", kind = "bought" },
  { key = "expired", kind = "expired" },
  { key = "removed", kind = "cancelled" },
}

-- formats = { sold, won, expired, removed } game format strings -> { { kind, pattern }, ... }.
-- A missing format is skipped.
function WFM.SubjectPatterns(formats)
  local list = {}
  for _, k in ipairs(KINDS) do
    local f = formats and formats[k.key]
    if type(f) == "string" and f ~= "" then
      list[#list + 1] = { kind = k.kind, pattern = WFM.FormatToPattern(f) }
    end
  end
  return list
end

-- A mail subject -> kind, item name; nil when no pattern matches.
function WFM.MailKind(subject, patterns)
  if type(subject) ~= "string" then
    return nil
  end
  for _, p in ipairs(patterns or {}) do
    local name = string.match(subject, p.pattern)
    if name then
      return p.kind, name
    end
  end
  return nil
end

-- The time a mail was sent, from the days it has left. The small offset absorbs float noise
-- (30 - 29.99 is not exactly 0.01), so the result is stable to the second.
function WFM.MailSentAt(now, daysLeft)
  return math.floor(now - (WFM.MAIL_DAYS - daysLeft) * 86400 + 0.001)
end

local function Num(n)
  return string.format("%.0f", n or 0)
end

function WFM.MailGroup(m)
  return table.concat({ tostring(m.character), tostring(m.kind), tostring(m.item), Num(m.count), Num(m.money) }, "|")
end

local FILL = { "itemID", "link", "other", "bid", "buyout", "deposit", "cut", "invoice", "faction", "region", "ruleset" }

-- Merges one mailbox read into the stored entries, in place; returns how many entries were added.
-- Per group (character|kind|item|count|money) both sides are sorted by sent time, and each read mail
-- takes the nearest unmatched stored entry within MAIL_MATCH_S (an earlier entry wins a tie).
function WFM.MergeMailRead(list, read, now)
  local stored, incoming, order = {}, {}, {}
  for i = 1, #list do
    local g = WFM.MailGroup(list[i])
    stored[g] = stored[g] or {}
    table.insert(stored[g], { e = list[i], at = list[i].sentAt or 0, i = i })
  end
  for i = 1, #read do
    local g = WFM.MailGroup(read[i])
    if not incoming[g] then
      incoming[g] = {}
      order[#order + 1] = g
    end
    table.insert(incoming[g], { m = read[i], at = read[i].sentAt or 0, i = i })
  end
  local function byTime(a, b)
    if a.at ~= b.at then
      return a.at < b.at
    end
    return a.i < b.i
  end
  local added = {}
  for _, g in ipairs(order) do
    local s, r = stored[g] or {}, incoming[g]
    table.sort(s, byTime)
    table.sort(r, byTime)
    local used = {}
    for _, item in ipairs(r) do
      local best, bestD
      for j, cand in ipairs(s) do
        if not used[j] then
          local d = math.abs(cand.at - item.at)
          if d <= WFM.MAIL_MATCH_S and (not bestD or d < bestD) then
            best, bestD = j, d
          end
        end
      end
      if best then
        used[best] = true
        local e = s[best].e
        for _, k in ipairs(FILL) do
          if e[k] == nil and item.m[k] ~= nil then
            e[k] = item.m[k]
          end
        end
      else
        local e = { seenAt = now }
        for k, v in pairs(item.m) do
          e[k] = v
        end
        e.seenAt = now
        added[#added + 1] = { e = e, i = item.i }
      end
    end
  end
  table.sort(added, function(a, b) return a.i < b.i end)
  for _, a in ipairs(added) do
    list[#list + 1] = a.e
  end
  return #added
end

-- Gives the newest post that has no auction id yet (and is at most ATTACH_WINDOW seconds old) the id.
function WFM.AttachAuctionID(posts, auctionID, now)
  local best
  for i = #posts, 1, -1 do
    local p = posts[i]
    if p.auctionID == nil and (p.at or 0) >= now - WFM.ATTACH_WINDOW and (not best or p.at > posts[best].at) then
      best = i
    end
  end
  if best then
    posts[best].auctionID = auctionID
    return true
  end
  return false
end

-- Keeps the elements for which keep(e) is true, in order, in place.
local function Filter(list, keep)
  local n = 0
  local total = #list
  for i = 1, total do
    local e = list[i]
    if keep(e) then
      n = n + 1
      list[n] = e
    end
  end
  for i = n + 1, total do
    list[i] = nil
  end
end

-- Drops the oldest entries (the front) until at most `cap` remain, in place.
local function Cap(list, cap)
  local drop = #list - cap
  if drop <= 0 then
    return
  end
  local total = #list
  for i = 1, total - drop do
    list[i] = list[i + drop]
  end
  for i = total - drop + 1, total do
    list[i] = nil
  end
end

-- Retention: records already sent age out; unsent ones stay. Then the caps, oldest first.
function WFM.TrimSales(t, now)
  local sentAt = t.salesSentAt or 0
  if t.posts then
    Filter(t.posts, function(p)
      return not ((p.at or 0) < sentAt and (p.at or 0) < now - WFM.POST_KEEP)
    end)
    Cap(t.posts, WFM.POSTS_CAP)
  end
  if t.mail then
    Filter(t.mail, function(m)
      return not ((m.seenAt or 0) < sentAt and (m.sentAt or 0) < now - WFM.MAIL_KEEP)
    end)
    Cap(t.mail, WFM.MAIL_CAP)
  end
end

-- Records added since the last send.
function WFM.SalesNewCount(t)
  local sentAt = t.salesSentAt or 0
  local n = 0
  for _, p in ipairs(t.posts or {}) do
    if (p.at or 0) > sentAt then
      n = n + 1
    end
  end
  for _, m in ipairs(t.mail or {}) do
    if (m.seenAt or 0) > sentAt then
      n = n + 1
    end
  end
  return n
end
