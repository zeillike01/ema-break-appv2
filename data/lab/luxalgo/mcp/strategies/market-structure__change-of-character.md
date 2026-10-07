---
strategy_name: "change of character"
slug: "change-of-character"
family: "market-structure"
source_url: "https://www.luxalgo.com/library/concept/change-of-character/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "inferred"
---

# change of character

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/change-of-character/
- **Family:** Structure (`market-structure`)
- **Quality Tier:** Tier 1
- **Confidence:** inferred

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | lower-timeframe, higher-timeframe |
| Indicators | `market-structure-breakers`, `market-structure-intrabar`, `market-structure-oscillator`, `market-structure-choch-bos-fractal`, `market-structure-scatter-dashboard`, `market-structure-targets-model`, `ict-anchored-market-structures-with-validation`, `cisd-projections`, `dtfx-algo-zones`, `htf-cisd-projections`, `mss-sweep-fib-retrace`, `smart-money-concepts-smc`, `fvg-liquidity-sweep-cisd`, `multi-timeframe-market-formation`, `pure-price-action-structures`, `pure-price-action-ict-tools` |
| Parameters | Swings Period=20, Maximum Breaks=1, Breaker Maximum Duration=1000 |

## Entry Rules

**Long:** Grade the context: a CHoCH that follows a sweep of the trend's high or low, especially after inducement has pulled early entries into the move, is the version reversal models are built around.

**Short:** Grade the context: a CHoCH that follows a sweep of the trend's high or low, especially after inducement has pulled early entries into the move, is the version reversal models are built around.

## Exit Rules

**Long:** As an exit mechanism: an opposing CHoCH serves as a structural trailing exit for trend positions, typically later than momentum-based exits but anchored to price levels rather than indicator readings.

**Short:** As an exit mechanism: an opposing CHoCH serves as a structural trailing exit for trend positions, typically later than momentum-based exits but anchored to price levels rather than indicator readings.

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** ## Implementations in the Library - Market Structure (Breakers) (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-breakers/ - Market Structure (Intrabar) (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-intrabar/ - Market Structure Oscillator (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-oscillator/ - Market Structure CHoCH/BOS (Fractal) (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-choch-bos-fractal/ - Market Structure & Scatter Dashboard (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-scatter-dashboard/ - Market Structure Targets Model (LuxAlgo): https://www.luxalgo.com/library/indicator/market-structure-targets-model/ - ICT Anchored Market Structures with Validation (LuxAlgo): https://www.luxalgo.com/library/indicator/ict-anchored-market-structures-with-validation/ - CISD Projections (LuxAlgo): https://www.luxalgo.com/library/indicator/cisd-projections/ - DTFX Algo Zones (LuxAlgo): https://www.luxalgo.com/library/indicator/dtfx-algo-zones/ - HTF CISD Projections (LuxAlgo): https://www.luxalgo.com/library/indicator/htf-cisd-projections/ - MSS Sweep Fib Retrace (LuxAlgo): https://www.luxalgo.com/library/indicator/mss-sweep-fib-retrace/ - Smart Money Concepts (SMC) (LuxAlgo): https://www.luxalgo.com/library/indicator/smart-money-concepts-smc/ - FVG + Liquidity Sweep + CISD (LuxAlgo): https://www.luxalgo.com/library/indicator/fvg-liquidity-sweep-cisd/ - Multi Timeframe Market Formation (LuxAlgo): https://www.luxalgo.com/library/indicator/multi-timeframe-market-formation/ - Pure Price Action Structures (LuxAlgo): https://www.luxalgo.com/library/indicator/pure-price-action-structures/ - Pure Price Action ICT Tools (LuxAlgo): https://www.luxalgo.com/library/indicator/pure-price-action-ict-tools/ ## Related concepts - Break of Structure: https://www.luxalgo.com/library/concept/break-of-structure/ - Swing Failure Pattern: https://www.luxalgo.com/library/concept/swing-failure-pattern/ - Internal vs External Structure: https://www.luxalgo.com/library/concept/internal-vs-external-structure/ - Strong vs Weak Swings: https://www.luxalgo.com/library/concept/strong-vs-weak-swings/ - Structure Invalidation: https://www.luxalgo.com/library/concept/structure-invalidation/ - Impulse Leg: https://www.luxalgo.com/library/concept/impulse-leg/ - Corrective Leg: https://www.luxalgo.com/library/concept/corrective-leg/ - Expansion → Retracement → Consolidation Cycle: https://www.luxalgo.com/library/concept/expansion-retracement-consolidation-cycle/ - Measured Move: https://www.luxalgo.com/library/concept/measured-move/ - Compression Into Level: https://www.luxalgo.com/library/concept/compression-into-level/ --- Source: https://www.luxalgo.com/library/concept/change-of-character/ (LuxAlgo Library, the encyclopedia of trading & technical analysis).
- **Trade Management:** As an exit mechanism: an opposing CHoCH serves as a structural trailing exit for trend positions, typically later than momentum-based exits but anchored to price levels rather than indicator readings.
- **Position Sizing:** not specified

## Filters
- **Session:** not specified

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Position Sizing: 1% account risk per trade (source does not document sizing)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- Entry rule comes from the concept's "how to identify" trigger step rather than a trading-section rule.
- Rule is stated for the move's own direction (pole/impulse) or as a mirror image, so it applies to both sides; the source does not pin a single side.
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `position_sizing` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry + explicit exit + documented risk handling.

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Market Structure (Breakers)", overlay = true, max_lines_count = 500, max_labels_count = 500)
//-----------------------------------------------------------------------------}
//Settings
//-----------------------------------------------------------------------------{
length = input.int(20, 'Swings Period', minval = 2)
breaks = input.int(1, 'Maximum Breaks', minval = 1)
maxDuration = input.int(1000, 'Breaker Maximum Duration')

//Style
bullCss = input.color(#089981, 'Bullish MS', inline = 'bull', group = 'Style')
bullBreakCss = input.color(#f23645, 'Breaker', inline = 'bull', group = 'Style')

bearCss = input.color(#f23645, 'Bearish MS', inline = 'bear', group = 'Style')
bearBreakCss = input.color(#089981, 'Breaker', inline = 'bear', group = 'Style')

//-----------------------------------------------------------------------------}
//UDT
//-----------------------------------------------------------------------------{
type breaker
    line level
    int  breaks = 0

//-----------------------------------------------------------------------------}
//Bullish Breaker
//-----------------------------------------------------------------------------{
var phx = 0  
var phcross = false
var bullms = array.new<breaker>(0)
var os = 0

n = bar_index
ph = fixnan(ta.pivothigh(length, length))

if ph != ph[1]
    phx := n-length
    phcross := false

//Test for bullish market structure
if close > ph and not phcross
    line.new(phx, ph, n, ph, color = bullCss)
    
    //MS label
    label.new(int(math.avg(phx, n)), ph, os == -1 ? 'MSS' : 'MSB'
      , textcolor = bullCss
      , color = color(na)
      , size = size.small
      , style = label.style_label_down)

    bullms.unshift(breaker.new(line.new(n, ph, n, ph, color = bullBreakCss, style = line.style_dotted)))
    phcross := true

    if bullms.size() > 100
        bullms.pop()
    
    os := 1

//Iterate trough existing bullish structures and test for breaks
break_down = false

if bullms.size() > 0
    for i = bullms.size()-1 to 0
        get = bullms.get(i)
        get.level.set_x2(n)
        
        if close < get.level.get_y2() and open > get.level.get_y2()
            get.breaks += 1

            if get.breaks == breaks
                bullms.remove(i)
                break_down := true

        else if (n - get.level.get_x1()) >= maxDuration
            bullms.remove(i).level.delete()

//Support events
support = false
if bullms.size() > 0
    lvl = bullms.get(0).level.get_y2()

    support := low < lvl and math.min(close, open) > lvl

//-----------------------------------------------------------------------------}
//Bearish Breaker
//-----------------------------------------------------------------------------{
var plx = 0  
var plcross = false
var bearms = array.new<breaker>(0)

pl = fixnan(ta.pivotlow(length, length))

if pl != pl[1]
    plx := n-length
    plcross := false

//Test for bearish market structure
if close < pl and not plcross
    line.new(plx, pl, n, pl, color = bearCss)

    //MS label
    label.new(int(math.avg(plx, n)), pl, os == 1 ? 'MSS' : 'MSB'
      , textcolor = bearCss
      , color = color(na)
      , size = size.small
      , style = label.style_label_up)

    bearms.unshift(breaker.new(line.new(n, pl, n, pl, color = bearBreakCss, style = line.style_dotted)))
    plcross := true

    if bearms.size() > 100
        bearms.pop()
    
    os := -1

//Iterate trough existing bearish structures and test for breaks
break_up = false

if bearms.size() > 0
    for i = bearms.size()-1 to 0
        get = bearms.get(i)
        get.level.set_x2(n)
        
        if close > get.level.get_y2() and open < get.level.get_y2()
            get.breaks += 1

            if get.breaks == breaks
                bearms.remove(i)
                break_up := true
        else if (n - get.level.get_x1()) >= maxDuration
            bearms.remove(i).level.delete()

//Resistance events
resistance = false
if bearms.size() > 0
    lvl = bearms.get(0).level.get_y2()

    resistance := high > lvl and math.max(close, open) < lvl

//-----------------------------------------------------------------------------}
//Plots
//-----------------------------------------------------------------------------{
plotchar(break_up, 'Bull MSB Breakout', '▲', location.belowbar, #089981)
plotchar(break_down, 'Bear MSB Breakout', '▼', location.abovebar, #f23645)

//Support events
plotcandle(high, high, low, low
  , 'Support Events'
  , na
  , na
  , bordercolor = support ? #089981 : na
  , display = display.all - display.status_line)

//Resistance events
plotcandle(high, high, low, low
  , 'Resistance Events'
  , na
  , na
  , bordercolor = resistance ? #f23645 : na
  , display = display.all - display.status_line)

//-----------------------------------------------------------------------------}
```
