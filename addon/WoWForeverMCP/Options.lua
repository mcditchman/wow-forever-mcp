-- The options panel: Options > AddOns > WoW Forever MCP (or /wf options). Built once when the
-- addon loads. While it is shown, a once-a-second ticker refreshes it; nothing runs while hidden.
-- Settings live in WOWFOREVERMCP_DB.settings (defaults and limits: Settings.lua).
-- Lua 5.1: no goto, no //.
local NAME = "WoW Forever MCP"

local CHAT_CHOICES = {
  { value = "all", label = "All" },
  { value = "results", label = "Results only" },
  { value = "none", label = "None" },
}
local KEEP_CHOICES = {
  { value = 1, label = "1" }, { value = 2, label = "2" }, { value = 3, label = "3" },
  { value = 4, label = "4" }, { value = 5, label = "5" },
}

local function Warn(msg)
  print("WF: " .. msg)
end

-- The saved settings; nil until the addon has loaded.
local function Cfg()
  return WOWFOREVERMCP_DB and WOWFOREVERMCP_DB.settings
end

local panel = CreateFrame("Frame")
panel.name = NAME

local widgets = {} -- refreshed from the settings by Refresh()

local function Label(parent, template, text)
  local fs = parent:CreateFontString(nil, "ARTWORK", template)
  fs:SetText(text)
  return fs
end

-- Makes the label part of the box's click area, as a normal check box label is.
local function ClickableLabel(box, label)
  box:SetHitRectInsets(0, -(label:GetStringWidth() + 6), 0, 0)
end

local title = Label(panel, "GameFontNormalLarge", NAME)
title:SetPoint("TOPLEFT", 16, -16)

---------------------------------------------------------------- status

local statusHead = Label(panel, "GameFontNormal", "Status")
statusHead:SetPoint("TOPLEFT", title, "BOTTOMLEFT", 0, -12)

local statusText = Label(panel, "GameFontHighlight", "")
statusText:SetPoint("TOPLEFT", statusHead, "BOTTOMLEFT", 8, -6)
statusText:SetPoint("RIGHT", panel, "RIGHT", -16, 0)
statusText:SetJustifyH("LEFT")
statusText:SetJustifyV("TOP")
statusText:SetHeight(90) -- five lines, so the buttons below don't move while a read is shown

local cheapButton = CreateFrame("Button", nil, panel, "UIPanelButtonTemplate")
cheapButton:SetSize(120, 24)
cheapButton:SetPoint("TOPLEFT", statusText, "BOTTOMLEFT", 0, -8)
cheapButton:SetText("Cheapest scan")
cheapButton:SetScript("OnClick", function()
  WFM.CheapScan()
end)

local fullButton = CreateFrame("Button", nil, panel, "UIPanelButtonTemplate")
fullButton:SetSize(100, 24)
fullButton:SetPoint("LEFT", cheapButton, "RIGHT", 8, 0)
fullButton:SetText("Full scan")
fullButton:SetScript("OnClick", function()
  WFM.FullScan()
end)

local sendButton = CreateFrame("Button", nil, panel, "UIPanelButtonTemplate")
sendButton:SetSize(210, 24)
sendButton:SetPoint("LEFT", fullButton, "RIGHT", 8, 0)
sendButton:SetText("Send to Claude (reloads UI)")
sendButton:SetScript("OnClick", function()
  WFM.Send()
end)

local scanHint = Label(panel, "GameFontDisableSmall", "Open the auction house to scan.")
scanHint:SetPoint("TOPLEFT", cheapButton, "BOTTOMLEFT", 0, -4)

---------------------------------------------------------------- settings

local settingsHead = Label(panel, "GameFontNormal", "Settings")
settingsHead:SetPoint("TOPLEFT", scanHint, "BOTTOMLEFT", 0, -16)

-- A check box with its label to the right.
local function CheckBox(anchor, text, key, onChange)
  local box = CreateFrame("CheckButton", nil, panel, "UICheckButtonTemplate")
  box:SetPoint("TOPLEFT", anchor, "BOTTOMLEFT", 4, -4)
  local label = Label(panel, "GameFontHighlight", text)
  label:SetPoint("LEFT", box, "RIGHT", 4, 0)
  ClickableLabel(box, label)
  box:SetScript("OnClick", function(self)
    local cfg = Cfg()
    if cfg then
      cfg[key] = self:GetChecked() and true or false
      if onChange then
        onChange()
      end
    end
  end)
  widgets[#widgets + 1] = function(cfg)
    box:SetChecked(cfg[key])
  end
  return box
end

-- One-of-several choices as a row of check boxes that behave like radio buttons.
local function ChoiceRow(anchor, heading, choices, key)
  local head = Label(panel, "GameFontHighlight", heading)
  head:SetPoint("TOPLEFT", anchor, "BOTTOMLEFT", 0, -10)
  local previousLabel
  local boxes = {}
  for i = 1, #choices do
    local choice = choices[i]
    local box = CreateFrame("CheckButton", nil, panel, "UICheckButtonTemplate")
    if previousLabel then
      box:SetPoint("LEFT", previousLabel, "RIGHT", 12, 0)
    else
      box:SetPoint("TOPLEFT", head, "BOTTOMLEFT", 0, -2)
    end
    local label = Label(panel, "GameFontHighlight", choice.label)
    label:SetPoint("LEFT", box, "RIGHT", 4, 0)
    ClickableLabel(box, label)
    previousLabel = label
    box:SetScript("OnClick", function()
      local cfg = Cfg()
      if cfg then
        cfg[key] = choice.value
      end
      for j = 1, #boxes do
        boxes[j].box:SetChecked(cfg and cfg[key] == boxes[j].value)
      end
    end)
    boxes[i] = { box = box, value = choice.value }
  end
  widgets[#widgets + 1] = function(cfg)
    for j = 1, #boxes do
      boxes[j].box:SetChecked(cfg[key] == boxes[j].value)
    end
  end
  return boxes[1].box
end

local recordBox = CheckBox(settingsHead, "Record cheapest prices from searches", "recordSearches")
local cheapOpenBox = CheckBox(recordBox, "Run my own cheapest scan when I open the AH", "cheapOnOpen")
local passiveBox = CheckBox(cheapOpenBox, "Also record full scans other addons start (e.g. AuctionDetonator)", "passive")
local minimapBox = CheckBox(passiveBox, "Show minimap button", "showMinimap", function()
  if WFM.UpdateMinimapButton then
    WFM.UpdateMinimapButton()
  end
end)
local inventoryBox = CheckBox(minimapBox, "Record my bags and bank", "recordInventory")
local chatRow = ChoiceRow(inventoryBox, "Chat messages:", CHAT_CHOICES, "chat")
ChoiceRow(chatRow, "Keep up to N unsent scans and captures (each):", KEEP_CHOICES, "keep")

---------------------------------------------------------------- refreshing

local function Refresh()
  local cfg = Cfg()
  if not cfg then
    return
  end
  for i = 1, #widgets do
    widgets[i](cfg)
  end
  local open = WFM.AHOpen and WFM.AHOpen()
  cheapButton:SetEnabled(open and true or false)
  fullButton:SetEnabled(open and true or false)
  if open then
    scanHint:Hide()
  else
    scanHint:Show()
  end
  local ok, lines = pcall(WFM.PanelStatusLines)
  statusText:SetText(ok and table.concat(lines, "\n") or "no status yet")
end

local ticker
panel:SetScript("OnShow", function()
  Refresh()
  if not ticker and C_Timer and C_Timer.NewTicker then
    ticker = C_Timer.NewTicker(1, Refresh)
  end
end)
panel:SetScript("OnHide", function()
  if ticker then
    ticker:Cancel()
    ticker = nil
  end
end)

-- Core calls this after each scan, and when the auction house opens or closes.
function WFM.OnScanChanged()
  if panel:IsShown() then
    Refresh()
  end
end

---------------------------------------------------------------- registering

local category
if Settings and Settings.RegisterCanvasLayoutCategory and Settings.RegisterAddOnCategory then
  local ok, made = pcall(Settings.RegisterCanvasLayoutCategory, panel, NAME)
  if ok and made then
    category = made
    pcall(Settings.RegisterAddOnCategory, category)
  end
end
local legacy = false
if not category and type(InterfaceOptions_AddCategory) == "function" then
  legacy = pcall(InterfaceOptions_AddCategory, panel)
end
if not category and not legacy then
  Warn("this game has no options panel API; use the /wf commands instead")
end

function WFM.OpenOptions()
  if category and Settings and Settings.OpenToCategory then
    local id = category.GetID and category:GetID() or category.ID
    local ok, err = pcall(Settings.OpenToCategory, id)
    if not ok then
      Warn("couldn't open the options panel: " .. tostring(err))
    end
  elseif legacy and type(InterfaceOptionsFrame_OpenToCategory) == "function" then
    -- The first call only opens the window on the wrong page in some clients.
    InterfaceOptionsFrame_OpenToCategory(panel)
    InterfaceOptionsFrame_OpenToCategory(panel)
  else
    Warn("this game has no options panel API; use the /wf commands instead")
  end
end
