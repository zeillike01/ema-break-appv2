---
strategy_name: "supply & demand zones"
slug: "supply-and-demand-zones"
family: "levels"
source_url: "https://www.luxalgo.com/library/concept/supply-and-demand-zones/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# supply & demand zones

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/supply-and-demand-zones/
- **Family:** levels
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | monthly (as referenced; default to 1H for backtest) |
| Indicators | Rally Base Drop Signals; Rally Base Drop SND Pivots; Supply Demand Profiles |
| Parameters | not specified |

## Entry Rules

**Long:**
- For set-and-forget entries: a limit order at the proximal edge with the stop beyond the distal edge, accepting more failed touches in exchange for best price and a fixed, known risk per attempt.

**Short:**
- For confirmation entries: wait for the first retest of a fresh zone and require a visible reaction, such as a rejection wick or a lower-timeframe structure shift, before committing; the fill is worse but the evidence is real.

## Exit Rules

**Long:**
- For set-and-forget entries: a limit order at the proximal edge with the stop beyond the distal edge, accepting more failed touches in exchange for best price and a fixed, known risk per attempt.
- For target selection: longs from demand are commonly aimed at the next opposing supply zone and shorts from supply at the next demand, so the zone map supplies both ends of the trade.

**Short:**
- For target selection: longs from demand are commonly aimed at the next opposing supply zone and shorts from supply at the next demand, so the zone map supplies both ends of the trade.

## Risk Management

- **Stop Loss:**
- For set-and-forget entries: a limit order at the proximal edge with the stop beyond the distal edge, accepting more failed touches in exchange for best price and a fixed, known risk per attempt.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
- **Position Sizing:**
risk framing, since the far edge of the zone defines the stop

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the traded timeframe; volume where referenced.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14) (fallback where source silent)
- Take Profit: 2 x risk (assumed)
- Position Sizing: 1% account risk per trade (assumed)
- Fees/Slippage: 0.05% per side (assumed)

## Extraction Notes
- Fields marked "not specified" (asset class, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- No explicit take-profit; Backtest Assumptions supply 2R.

## Pine Script Source (if available)
Source indicator: rally-base-drop-signals

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Rally Base Drop Signals", "RBD Signals", overlay = true)
//---------------------------------------------------------------------------------------------------------------------}
//Inputs
//---------------------------------------------------------------------------------------------------------------------{
rbdTog = input.bool(true, title = "Rally | Base | Drop", group = "Sequences")
rbrTog = input.bool(true, title = "Rally | Base | Rally", group = "Sequences")
dbdTog = input.bool(true, title = "Drop | Base | Drop", group = "Sequences")
dbrTog = input.bool(true, title = "Drop | Base | Rally", group = "Sequences")


bcType = input.string("Full Color", title = "Bar Color Logic", options = ["Full Color", "Color on Detection", "No Color"], group = "Style", tooltip = "Full Color: Colors the full 'Rally' or 'Drop' candles, coloring the first bar of the pattern historically.\n\nColor on Detection: Only Colors the literal bars detecting the patterns. Will not historically color the first bar of the 'Rally' or 'Drop'.\n\nNo Color: Disables Bar Coloring.")

rallyCol = input.color(#089981c0, title = "Rally Color", group = "Style")
baseCol = input.color(#00000000,title = "Base Color", group = "Style")
dropCol = input.color(#f23645c0,title = "Drop Color", group = "Style")
txtCol = input.color(color.gray, title = "Label Color", group = "Style")
labSize = str.lower(input.string("Small",title = "Label Size", options = ["Tiny","Small","Normal","Large","Huge"], group = "Style"))

//---------------------------------------------------------------------------------------------------------------------}
//Calcs
//---------------------------------------------------------------------------------------------------------------------{
gc = close > open
rc = close < open

rally = gc and gc[1]
drop = rc and rc[1]
base = not rally and not drop

var o = array.new_string(3,"")

if base and o.last() != "B"
    o.shift()
    o.push("B")
if rally and o.last() != "R"
    o.shift()
    o.push("R")
if drop and o.last() != "D"
    o.shift()
    o.push("D")

readout = str.replace_all(str.tostring(o),", ","")

RBD = readout == "[RBD]" and readout[1] != "[RBD]" and rbdTog
RBR = readout == "[RBR]" and readout[1] != "[RBR]" and rbrTog
DBD = readout == "[DBD]" and readout[1] != "[DBD]" and dbdTog
DBR = readout == "[DBR]" and readout[1] != "[DBR]" and dbrTog

//---------------------------------------------------------------------------------------------------------------------}
//Displays
//---------------------------------------------------------------------------------------------------------------------{
barColor = switch bcType
    "Full Color" => rally ? rallyCol : drop ? dropCol : base ? baseCol : na
    "Color on Detection" => RBR or DBR ? rallyCol : DBD or RBD ? dropCol : na
    => na

barcolor(barColor, title = 'Bar Color')

plotshape(RBD, text = "RBD", style = shape.triangledown, color = dropCol, textcolor = txtCol, display = display.pane)
plotshape(RBR, text = "RBR", style = shape.triangleup, location = location.belowbar, color = rallyCol, textcolor = txtCol, display = display.pane)
plotshape(DBD, text = "DBD", style = shape.triangledown, color = dropCol, textcolor = txtCol, display = display.pane)
plotshape(DBR, text = "DBR", style = shape.triangleup, location = location.belowbar, color = rallyCol, textcolor = txtCol, display = display.pane)

//---------------------------------------------------------------------------------------------------------------------}
```
