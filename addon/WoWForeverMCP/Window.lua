-- The WF window: a small movable window that docks to the right of the auction house and shows
-- the scan status with the scan buttons. /wf toggles it; it opens with the auction house when it was
-- open at the last close. Built once at load. While it is shown a once-a-second ticker refreshes it;
-- nothing runs while hidden. Position and open state live in WOWFOREVERMCP_DB.settings
-- (windowPos, windowOpen); the lines come from WFM.WindowStatusLines (Core.lua, Settings.lua).
-- Lua 5.1: no goto, no //.
local NAME = "WoWForeverMCPWindow"
local WIDTH, HEIGHT = 300, 214

local function Cfg()
  return WOWFOREVERMCP_DB and WOWFOREVERMCP_DB.settings
end

local frame = CreateFrame("Frame", NAME, UIParent, "BasicFrameTemplateWithInset")
frame:SetSize(WIDTH, HEIGHT)
frame:SetFrameStrata("MEDIUM")
frame:SetToplevel(true)
frame:SetClampedToScreen(true)
frame:SetMovable(true)
frame:EnableMouse(true)
frame:Hide()

if frame.TitleText then
  frame.TitleText:SetText("WoW Forever")
end
if not frame.CloseButton then
  local closeButton = CreateFrame("Button", nil, frame, "UIPanelCloseButton")
  closeButton:SetPoint("TOPRIGHT", -2, -2)
end

---------------------------------------------------------------- placing

-- Under the AH's right edge while it is shown and no position was saved; else where it was dragged to,
-- else the middle of the screen.
local function Place()
  frame:ClearAllPoints()
  local cfg = Cfg()
  local pos = cfg and cfg.windowPos
  local ah = _G.AuctionHouseFrame
  if pos then
    frame:SetPoint(pos.point, UIParent, pos.point, pos.x, pos.y)
  elseif ah and ah:IsShown() then
    frame:SetPoint("TOPLEFT", ah, "TOPRIGHT", 0, 0)
  else
    frame:SetPoint("CENTER", UIParent, "CENTER", 0, 0)
  end
end

local titleBar = CreateFrame("Frame", nil, frame)
titleBar:SetPoint("TOPLEFT", 0, 0)
titleBar:SetPoint("TOPRIGHT", -26, 0)
titleBar:SetHeight(24)
titleBar:EnableMouse(true)
titleBar:RegisterForDrag("LeftButton")
titleBar:SetScript("OnDragStart", function()
  frame:StartMoving()
end)
titleBar:SetScript("OnDragStop", function()
  frame:StopMovingOrSizing()
  local cfg = Cfg()
  local left, top = frame:GetLeft(), frame:GetTop()
  if cfg and left and top then
    cfg.windowPos = { point = "TOPLEFT", x = left, y = top - UIParent:GetTop() }
    Place()
  end
end)
titleBar:SetScript("OnMouseUp", function(_, button)
  if button == "RightButton" then
    local cfg = Cfg()
    if cfg then
      cfg.windowPos = nil
    end
    Place()
  end
end)
titleBar:SetScript("OnEnter", function(self)
  GameTooltip:SetOwner(self, "ANCHOR_BOTTOM")
  GameTooltip:SetText("Drag to move. Right-click to dock beside the auction house again.")
  GameTooltip:Show()
end)
titleBar:SetScript("OnLeave", function()
  GameTooltip:Hide()
end)

---------------------------------------------------------------- contents

local status = frame:CreateFontString(nil, "ARTWORK", "GameFontHighlight")
status:SetPoint("TOPLEFT", frame, "TOPLEFT", 14, -32)
status:SetPoint("RIGHT", frame, "RIGHT", -14, 0)
status:SetJustifyH("LEFT")
status:SetJustifyV("TOP")
status:SetHeight(96) -- six lines, so the buttons below never move

local function Button(text, width)
  local b = CreateFrame("Button", nil, frame, "UIPanelButtonTemplate")
  b:SetSize(width, 22)
  b:SetText(text)
  if b.SetMotionScriptsWhileDisabled then
    b:SetMotionScriptsWhileDisabled(true) -- so a disabled button can still explain itself
  end
  return b
end

-- text: a string, or a function returning the tooltip for the button's current state.
local function Tip(button, text)
  button:SetScript("OnEnter", function(self)
    local t = type(text) == "function" and text() or text
    if t and t ~= "" then
      GameTooltip:SetOwner(self, "ANCHOR_BOTTOM")
      GameTooltip:SetText(t, nil, nil, nil, nil, true)
      GameTooltip:Show()
    end
  end)
  button:SetScript("OnLeave", function()
    GameTooltip:Hide()
  end)
end

local cheapButton = Button("Cheapest scan", 130)
cheapButton:SetPoint("TOPLEFT", status, "BOTTOMLEFT", 0, -6)
cheapButton:SetScript("OnClick", function()
  WFM.CheapScan()
end)
Tip(cheapButton, function()
  if WFM.CheapScanState() then
    return "Stops the cheapest scan; the prices read so far are kept."
  end
  if not WFM.AHOpen() then
    return "Open the auction house to scan."
  end
  return "Reads the cheapest price of every item with a few searches."
end)

local fullButton = Button("Full scan", 130)
fullButton:SetPoint("LEFT", cheapButton, "RIGHT", 8, 0)
fullButton:SetScript("OnClick", function()
  WFM.FullScan()
end)
Tip(fullButton, function()
  if not WFM.AHOpen() then
    return "Open the auction house to scan."
  end
  local left = WFM.FullCooldownLeft()
  if left > 0 then
    return string.format("The game allows a full scan every 15 minutes: %.0f min left.", math.ceil(left / 60))
  end
  return "Reads the whole auction house. The game sometimes doesn't answer."
end)

local sendButton = Button("Send to Claude", 130)
sendButton:SetPoint("TOPLEFT", cheapButton, "BOTTOMLEFT", 0, -6)
sendButton:SetScript("OnClick", function()
  WFM.Send()
end)
Tip(sendButton, "Saves the scans and reloads the UI so Claude gets them.")

local settingsButton = Button("Settings...", 130)
settingsButton:SetPoint("LEFT", sendButton, "RIGHT", 8, 0)
settingsButton:SetScript("OnClick", function()
  WFM.OpenOptions()
end)

---------------------------------------------------------------- refreshing

local function Refresh()
  if not (WOWFOREVERMCP_DB and WOWFOREVERMCP_DB.scans) then
    return
  end
  local ok, lines = pcall(WFM.WindowStatusLines)
  status:SetText(ok and table.concat(lines, "\n") or "no status yet")
  local open = WFM.AHOpen() and true or false
  local scanning = WFM.CheapScanState() ~= nil
  cheapButton:SetText(scanning and "Stop" or "Cheapest scan")
  cheapButton:SetEnabled(open or scanning)
  local left = WFM.FullCooldownLeft()
  fullButton:SetText(left > 0 and string.format("Full scan (%.0f min)", math.ceil(left / 60)) or "Full scan")
  fullButton:SetEnabled(open and left <= 0)
end

local ticker
frame:SetScript("OnShow", function()
  Refresh()
  if not ticker and C_Timer and C_Timer.NewTicker then
    ticker = C_Timer.NewTicker(1, Refresh)
  end
end)
frame:SetScript("OnHide", function()
  if ticker then
    ticker:Cancel()
    ticker = nil
  end
end)

-- Core calls this when the status changes (after a scan, when the AH opens or closes, ...).
function WFM.OnWindowChanged()
  if frame:IsShown() then
    Refresh()
  end
end

---------------------------------------------------------------- showing and hiding

-- Hiding because the auction house closed keeps windowOpen; any other hide (the x, Escape, /wf)
-- is the user closing it.
local autoHide = false

frame:HookScript("OnHide", function()
  local cfg = Cfg()
  if cfg and not autoHide then
    cfg.windowOpen = false
  end
end)

function WFM.ShowWindow(show)
  local cfg = Cfg()
  if show then
    if cfg then
      cfg.windowOpen = true
    end
    Place()
    frame:Show()
  else
    frame:Hide() -- OnHide records the close
  end
end

function WFM.ToggleWindow()
  WFM.ShowWindow(not frame:IsShown())
end

if type(UISpecialFrames) == "table" then
  tinsert(UISpecialFrames, NAME)
end

local events = CreateFrame("Frame")
events:RegisterEvent("AUCTION_HOUSE_SHOW")
events:RegisterEvent("AUCTION_HOUSE_CLOSED")
events:SetScript("OnEvent", function(_, event)
  local cfg = Cfg()
  if not cfg then
    return
  end
  if event == "AUCTION_HOUSE_SHOW" then
    if cfg.windowOpen then
      Place()
      frame:Show()
    end
  elseif frame:IsShown() then
    autoHide = true
    frame:Hide()
    autoHide = false
  end
end)
