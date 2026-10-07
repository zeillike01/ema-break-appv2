---
strategy_name: "expansion → retracement → consolidation cycle"
slug: "expansion-retracement-consolidation-cycle"
family: "market-structure"
source_url: "https://www.luxalgo.com/library/concept/expansion-retracement-consolidation-cycle/"
quality_tier: "Tier 2"
direction: "Long"
source_confidence: "partial"
---

# expansion → retracement → consolidation cycle

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/expansion-retracement-consolidation-cycle/
- **Family:** Structure (`market-structure`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | higher-timeframe, weekly, intraday, lower timeframe |
| Indicators | `master-pattern` |
| Parameters | Contraction Detection Lookback=3, Liquidity Levels=20, Show Major Pattern=true, Show Minor Pattern=true, Bullish Pattern=color.teal, Area=true, Line=true, Bearish Pattern=color.red, Show Liquidity Levels=true, Upper Liquidity=color.teal |

## Entry Rules

**Long:** As an entry map: continuation traders let the retracement come back into the origin of the prior expansion or the old consolidation before committing, rather than buying the middle of a stretched leg.

**Short:** not specified

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** ## Implementations in the Library - Master Pattern (LuxAlgo): https://www.luxalgo.com/library/indicator/master-pattern/ ## Related concepts - Break of Structure: https://www.luxalgo.com/library/concept/break-of-structure/ - Change of Character: https://www.luxalgo.com/library/concept/change-of-character/ - Swing Failure Pattern: https://www.luxalgo.com/library/concept/swing-failure-pattern/ - Internal vs External Structure: https://www.luxalgo.com/library/concept/internal-vs-external-structure/ - Strong vs Weak Swings: https://www.luxalgo.com/library/concept/strong-vs-weak-swings/ - Structure Invalidation: https://www.luxalgo.com/library/concept/structure-invalidation/ - Impulse Leg: https://www.luxalgo.com/library/concept/impulse-leg/ - Corrective Leg: https://www.luxalgo.com/library/concept/corrective-leg/ - Measured Move: https://www.luxalgo.com/library/concept/measured-move/ - Compression Into Level: https://www.luxalgo.com/library/concept/compression-into-level/ --- Source: https://www.luxalgo.com/library/concept/expansion-retracement-consolidation-cycle/ (LuxAlgo Library, the encyclopedia of trading & technical analysis).
- **Trade Management:** not specified
- **Position Sizing:** Consolidation resumes when price stops making new extremes in either direction and bar ranges contract; set the new RH and RL from that span's highs and lows.

## Filters
- **Session:** Labels are provisional in real time, so the goal is a consistent procedure applied the same way every session.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Trade Management: none beyond the stop and target above (source does not document management)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).
- Trade management (trailing/breakeven/partials) is not documented in the source.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Master Pattern", "Master Pattern Indicator", overlay = true, max_boxes_count = 500, max_lines_count = 500)
//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{
length = input.int(3, 'Contraction Detection Lookback', minval = 1)
liqLength = input.int(20, 'Liquidity Levels', minval = 1)

showMajor = input.bool(true, 'Show Major Pattern')
showMinor = input.bool(true, 'Show Minor Pattern')

//Style
bullCss = input.color(color.teal, 'Bullish Pattern', inline = 'bull', group = 'Pattern Style')
showBullBox = input.bool(true, 'Area', inline = 'bull', group = 'Pattern Style')
showBullLvl = input.bool(true, 'Line', inline = 'bull', group = 'Pattern Style')

bearCss = input.color(color.red, 'Bearish Pattern', inline = 'bear', group = 'Pattern Style')
showBearBox = input.bool(true, 'Area', inline = 'bear', group = 'Pattern Style')
showBearLvl = input.bool(true, 'Line', inline = 'bear', group = 'Pattern Style')

//Liquidity Style
showLiq = input.bool(true, 'Show Liquidity Levels', group = 'Liquidity')
bullLiqCss = input.color(color.teal, 'Upper Liquidity', group = 'Liquidity')
bearLiqCss = input.color(color.red, 'Lower Liquidity', group = 'Liquidity')

//-----------------------------------------------------------------------------}
//UDT
//-----------------------------------------------------------------------------{
type mp
    box area
    line avg
    bool breakup
    bool breakdn

//-----------------------------------------------------------------------------}
//Detect contraction
//-----------------------------------------------------------------------------{
var phy = 0., var phx = 0, var pht = 0.
var ply = 0., var plx = 0, var plt = 0.

var float top = na
var float btm = na

n = bar_index
ph = ta.pivothigh(length, length)
pl = ta.pivotlow(length, length)

if ph
    pht := math.sign(ph - phy)
    phy := ph

    if pht == -1 and plt == 1
        top := ph
        btm := ply
        phx := n-length

if pl
    plt := math.sign(pl - ply)
    ply := pl

    if pht  == -1 and plt == 1
        top := phy
        btm := pl
        plx := n-length

//-----------------------------------------------------------------------------}
//Set pattern
//-----------------------------------------------------------------------------{
var mp master = mp.new()

//Detect master pattern
isbull = high[length] > top and top > btm
isbear = low[length] < btm and top > btm

if isbull or isbear
    css = isbull ? bullCss : bearCss

    master.avg.set_x2(n-length)

    val = math.avg(top, btm)

    //Create new master pattern object
    master := mp.new(
      (isbull and showBullBox) or (isbear and showBearBox) ? box.new(math.max(phx, plx), top, n-length, btm, na, bgcolor = showMinor ? color.new(css, 50) : na) : na
      , (isbull and showBullLvl) or (isbear and showBearLvl) ? line.new(n-length, val, n, val, color = showMinor ? css : na) : na
      , isbull
      , isbear)

    top := na
    btm := na

//Determine if pattern switch to major
if master.breakup
    if low < master.area.get_bottom()
        if not showMajor
            master.area.delete()
            master.avg.delete()
        else
            master.area.set_border_color(bullCss)
            if not showMinor
                master.area.set_bgcolor(color.new(bullCss, 50))
                master.avg.set_color(bullCss)
else if master.breakdn
    if high > master.area.get_top()
        if not showMajor
            master.area.delete()
            master.avg.delete()
        else
            master.area.set_border_color(bearCss)
            if not showMinor
                master.area.set_bgcolor(color.new(bearCss, 50))
                master.avg.set_color(bearCss)

//Set friction level x2 coordinate to current bar
if not na(master.avg)
    master.avg.set_x2(n)

//-----------------------------------------------------------------------------}
//Liquidity levels
//-----------------------------------------------------------------------------{
var line liqup = na, var liqup_reach = false
var line liqdn = na, var liqdn_reach = false

liqph = ta.pivothigh(liqLength, liqLength)
liqpl = ta.pivotlow(liqLength, liqLength)

//Set upper liquidity
if liqph and showLiq
    if not liqup_reach
        liqup.set_x2(n-liqLength)

    liqup := line.new(n-liqLength, liqph, n, liqph, color = bullLiqCss, style = line.style_dotted)
    liqup_reach := false
else if not liqup_reach and showLiq
    liqup.set_x2(n)

    if high > liqup.get_y1()
        liqup_reach := true

//Set lower liquidity
if liqpl and showLiq
    if not liqdn_reach
        liqdn.set_x2(n-liqLength)

    liqdn := line.new(n-liqLength, liqpl, n, liqpl, color = bearLiqCss, style = line.style_dotted)
    liqdn_reach := false
else if not liqdn_reach and showLiq
    liqdn.set_x2(n)

    if low < liqdn.get_y1()
        liqdn_reach := true

//-----------------------------------------------------------------------------}
```
