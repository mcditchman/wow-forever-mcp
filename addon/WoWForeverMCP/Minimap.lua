-- The minimap button (our own code, no library): left-click opens the WF window, right-click sends
-- to Claude (reloads), drag moves it around the minimap edge. Position and visibility live in
-- WOWFOREVERMCP_DB.settings (minimapAngle, showMinimap). Pure helpers: Settings.lua
-- (MinimapPosition, MinimapAngle, SendGuard). Lua 5.1: no goto, no //.
local NAME = "WoWForeverMCPMinimapButton"
local DOT = " \194\183 "
local EDGE = 5 -- pixels the button centre sits outside the minimap's half-width

local function Cfg()
  return WOWFOREVERMCP_DB and WOWFOREVERMCP_DB.settings
end

local button = CreateFrame("Button", NAME, Minimap)
button:SetSize(31, 31)
button:SetFrameStrata("MEDIUM")
button:SetFrameLevel(8)
button:RegisterForClicks("LeftButtonUp", "RightButtonUp")
button:RegisterForDrag("LeftButton")
button:SetHighlightTexture("Interface/Minimap/UI-Minimap-ZoomButton-Highlight")

local icon = button:CreateTexture(nil, "BACKGROUND")
icon:SetTexture("Interface/Icons/INV_Misc_Coin_02")
icon:SetSize(20, 20)
icon:SetPoint("CENTER", 0, 1)
icon:SetTexCoord(0.08, 0.92, 0.08, 0.92)

local border = button:CreateTexture(nil, "OVERLAY")
border:SetTexture("Interface/Minimap/MiniMap-TrackingBorder")
border:SetSize(53, 53)
border:SetPoint("TOPLEFT")

local function Place()
  local cfg = Cfg()
  local angle = cfg and cfg.minimapAngle or 200
  local x, y = WFM.MinimapPosition(angle, Minimap:GetWidth() / 2 + EDGE)
  button:ClearAllPoints()
  button:SetPoint("CENTER", Minimap, "CENTER", x, y)
end

-- Shows or hides the button as the setting says. The options page calls this when the box is toggled.
function WFM.UpdateMinimapButton()
  local cfg = Cfg()
  if cfg and cfg.showMinimap == false then
    button:Hide()
  else
    Place()
    button:Show()
  end
end

---------------------------------------------------------------- dragging

local function FollowCursor()
  local cx, cy = Minimap:GetCenter()
  local scale = Minimap:GetEffectiveScale()
  local mx, my = GetCursorPosition()
  local cfg = Cfg()
  if cfg then
    cfg.minimapAngle = WFM.MinimapAngle(mx / scale - cx, my / scale - cy)
  end
  Place()
end

button:SetScript("OnDragStart", function(self)
  GameTooltip:Hide()
  self:SetScript("OnUpdate", FollowCursor)
end)
button:SetScript("OnDragStop", function(self)
  self:SetScript("OnUpdate", nil)
  FollowCursor()
end)

---------------------------------------------------------------- clicking

button:SetScript("OnClick", function(_, mouse)
  if mouse == "RightButton" then
    WFM.GuardedSend()
  elseif WFM.ToggleWindow then
    WFM.ToggleWindow()
  end
end)

---------------------------------------------------------------- tooltip

local function CheapestAge()
  local open = WFM.Capture and WFM.Capture()
  if open and open:Count() > 0 then
    return "now"
  end
  local saved = WFM.LastCapture and WFM.LastCapture()
  if saved and saved.endedAt then
    return WFM.WindowAge(time() - saved.endedAt)
  end
  return "none yet"
end

button:SetScript("OnEnter", function(self)
  GameTooltip:SetOwner(self, "ANCHOR_LEFT")
  GameTooltip:AddLine("WoW Forever MCP")
  local unsent = WFM.UnsentCount and WFM.UnsentCount() or 0
  GameTooltip:AddLine(string.format("Unsent: %.0f%scheapest prices %s", unsent, DOT, CheapestAge()), 1, 1, 1)
  GameTooltip:AddLine("Left-click: open window", 0.8, 0.8, 0.8)
  GameTooltip:AddLine("Right-click: send to Claude (reloads)", 0.8, 0.8, 0.8)
  GameTooltip:Show()
end)
button:SetScript("OnLeave", function()
  GameTooltip:Hide()
end)

-- The saved settings exist once every addon has loaded.
local events = CreateFrame("Frame")
events:RegisterEvent("PLAYER_LOGIN")
events:SetScript("OnEvent", WFM.UpdateMinimapButton)
