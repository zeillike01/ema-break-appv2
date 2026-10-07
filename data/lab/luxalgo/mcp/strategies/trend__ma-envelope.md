---
strategy_name: "MA envelope"
slug: "ma-envelope"
family: "trend"
source_url: "https://www.luxalgo.com/library/concept/ma-envelope/"
quality_tier: "Tier 2"
direction: "Both"
source_confidence: "partial"
---

# MA envelope

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/ma-envelope/
- **Family:** Trend (`trend`)
- **Quality Tier:** Tier 2
- **Confidence:** partial

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | higher-timeframe, daily, intraday |
| Indicators | `adjustable-ma-alternating-extremities`, `ma-envelope` |
| Parameters | 50, 2., As Smoothed Candles=false, Show Alternating Extremities=true, Lag=1., Overshoot=.5 |

## Entry Rules

**Long:** As a directional gate: taking longs only while price holds above the center line, or the lower band for a looser filter, the way a higher-timeframe trend filter gates entries.

**Short:** As a directional gate: taking longs only while price holds above the center line, or the lower band for a looser filter, the way a higher-timeframe trend filter gates entries.

## Exit Rules

**Long:** not specified

**Short:** not specified

## Risk Management

- **Stop Loss:** not specified
- **Take Profit:** not specified
- **Trade Management:** ## MA Envelope vs other band tools - **Supertrend** (https://www.luxalgo.com/library/concept/supertrend/): Both wrap price in offset bands, but Supertrend scales its offset by ATR and turns the band into a one-sided trailing stop that flips with trend.
- **Position Sizing:** Keltner Channels offset an exponential average by a multiple of average true range, so their width expands and contracts with measured volatility; envelope width is a fixed percent that changes only by hand.

## Filters
- **Session:** An offset that contains ordinary swings on a quiet large-cap daily chart will be far too tight for crypto or fast intraday markets.

## Data Requirements
OHLCV bars on the source's timeframe. The concept page requires no tick, order-book or depth data.

## Backtest Assumptions
> Only present if any source field is `"not specified"`.

- Stop Loss: 1.5 x ATR(14) from entry (source does not document a stop)
- Take Profit: 2 x risk (source does not document a target)
- Fees/Slippage: 0.05% per side
- Execution: signals evaluated on bar close; fills at next bar open

## Extraction Notes
- `stop_loss` is "not specified" in the source — see Backtest Assumptions.
- `take_profit` is "not specified" in the source — see Backtest Assumptions.
- Tier assigned by content rule: direction + explicit entry; exit must be reconstructed (see Backtest Assumptions).

## Pine Script Source (if available)
```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("Adjustable MA & Alternating Extremities","AMA&AA",overlay=true)
length   = input.int(50, minval=2)
mult     = input.float(2., minval=1)
show     = input.bool(false, "As Smoothed Candles")
show_ext = input.bool(true, "Show Alternating Extremities")

alpha  = input.float(1., "Lag", minval=0, step=.1, tooltip='Control the lag of the moving average (higher = more lag)', group='Kernel Parameters')
beta   = input.float(.5, "Overshoot", minval=0, step=.1, tooltip='Control the overshoot amplitude of the moving average (higher = overshoots with an higher amplitude)', group='Kernel Parameters')
//----
src = close
var os = 0
var b = array.new_float(0)
var css = array.new_color(na)
if barstate.isfirst
    for i = 0 to length-1
        x = i/(length-1)
        w = math.sin(2*3.14159*math.pow(x,alpha))*(1 - math.pow(x,beta))
        array.push(b,w)
    array.push(css,#FF1100)
    array.push(css,#FF1200)
    array.push(css,#FF1400)
    array.push(css,#FF1500)
    array.push(css,#FF1700)
    array.push(css,#FF1800)
    array.push(css,#FF1A00)
    array.push(css,#FF1B00)
    array.push(css,#FF1D00)
    array.push(css,#FF1F00)
    array.push(css,#FF2000)
    array.push(css,#FF2200)
    array.push(css,#FF2300)
    array.push(css,#FF2500)
    array.push(css,#FF2600)
    array.push(css,#FF2800)
    array.push(css,#FF2900)
    array.push(css,#FF2B00)
    array.push(css,#FF2D00)
    array.push(css,#FF2E00)
    array.push(css,#FF3000)
    array.push(css,#FF3100)
    array.push(css,#FF3300)
    array.push(css,#FF3400)
    array.push(css,#FF3600)
    array.push(css,#FF3700)
    array.push(css,#FF3900)
    array.push(css,#FF3B00)
    array.push(css,#FF3C00)
    array.push(css,#FF3E00)
    array.push(css,#FF3F00)
    array.push(css,#FF4100)
    array.push(css,#FF4200)
    array.push(css,#FF4400)
    array.push(css,#FF4500)
    array.push(css,#FF4700)
    array.push(css,#FF4900)
    array.push(css,#FF4A00)
    array.push(css,#FF4C00)
    array.push(css,#FF4D00)
    array.push(css,#FF4F00)
    array.push(css,#FF5000)
    array.push(css,#FF5200)
    array.push(css,#FF5300)
    array.push(css,#FF5500)
    array.push(css,#FF5700)
    array.push(css,#FF5800)
    array.push(css,#FF5A00)
    array.push(css,#FF5B00)
    array.push(css,#FF5D00)
    array.push(css,#FF5E00)
    array.push(css,#FF6000)
    array.push(css,#FF6200)
    array.push(css,#FF6300)
    array.push(css,#FF6500)
    array.push(css,#FF6600)
    array.push(css,#FF6800)
    array.push(css,#FF6900)
    array.push(css,#FF6B00)
    array.push(css,#FF6C00)
    array.push(css,#FF6E00)
    array.push(css,#FF7000)
    array.push(css,#FF7100)
    array.push(css,#FF7300)
    array.push(css,#FF7400)
    array.push(css,#FF7600)
    array.push(css,#FF7700)
    array.push(css,#FF7900)
    array.push(css,#FF7A00)
    array.push(css,#FF7C00)
    array.push(css,#FF7E00)
    array.push(css,#FF7F00)
    array.push(css,#FF8100)
    array.push(css,#FF8200)
    array.push(css,#FF8400)
    array.push(css,#FF8500)
    array.push(css,#FF8700)
    array.push(css,#FF8800)
    array.push(css,#FF8A00)
    array.push(css,#FF8C00)
    array.push(css,#FF8D00)
    array.push(css,#FF8F00)
    array.push(css,#FF9000)
    array.push(css,#FF9200)
    array.push(css,#FF9300)
    array.push(css,#FF9500)
    array.push(css,#FF9600)
    array.push(css,#FF9800)
    array.push(css,#FF9A00)
    array.push(css,#FF9B00)
    array.push(css,#FF9D00)
    array.push(css,#FF9E00)
    array.push(css,#FFA000)
    array.push(css,#FFA100)
    array.push(css,#FFA300)
    array.push(css,#FFA400)
    array.push(css,#FFA600)
    array.push(css,#FFA800)
    array.push(css,#FFA900)
    array.push(css,#FFAB00)
    array.push(css,#FDAC00)
    array.push(css,#FBAD02)
    array.push(css,#F9AE03)
    array.push(css,#F7AE04)
    array.push(css,#F5AF06)
    array.push(css,#F3B007)
    array.push(css,#F1B108)
    array.push(css,#EFB20A)
    array.push(css,#EDB30B)
    array.push(css,#EBB30C)
    array.push(css,#E9B40E)
    array.push(css,#E7B50F)
    array.push(css,#E4B610)
    array.push(css,#E2B712)
    array.push(css,#E0B813)
    array.push(css,#DEB814)
    array.push(css,#DCB916)
    array.push(css,#DABA17)
    array.push(css,#D8BB18)
    array.push(css,#D6BC1A)
    array.push(css,#D4BD1B)
    array.push(css,#D2BD1C)
    array.push(css,#D0BE1E)
    array.push(css,#CEBF1F)
    array.push(css,#CCC020)
    array.push(css,#C9C122)
    array.push(css,#C7C223)
    array.push(css,#C5C224)
    array.push(css,#C3C326)
    array.push(css,#C1C427)
    array.push(css,#BFC528)
    array.push(css,#BDC62A)
    array.push(css,#BBC72B)
    array.push(css,#B9C72C)
    array.push(css,#B7C82E)
    array.push(css,#B5C92F)
    array.push(css,#B3CA30)
    array.push(css,#B0CB32)
    array.push(css,#AECC33)
    array.push(css,#ACCC34)
    array.push(css,#AACD36)
    array.push(css,#A8CE37)
    array.push(css,#A6CF38)
    array.push(css,#A4D03A)
    array.push(css,#A2D13B)
    array.push(css,#A0D13C)
    array.push(css,#9ED23E)
    array.push(css,#9CD33F)
    array.push(css,#9AD440)
    array.push(css,#98D542)
    array.push(css,#95D643)
    array.push(css,#93D644)
    array.push(css,#91D746)
    array.push(css,#8FD847)
    array.push(css,#8DD948)
    array.push(css,#8BDA4A)
    array.push(css,#89DB4B)
    array.push(css,#87DB4C)
    array.push(css,#85DC4E)
    array.push(css,#83DD4F)
    array.push(css,#81DE50)
    array.push(css,#7FDF52)
    array.push(css,#7CE053)
    array.push(css,#7AE054)
    array.push(css,#78E156)
    array.push(css,#76E257)
    array.push(css,#74E358)
    array.push(css,#72E45A)
    array.push(css,#70E55B)
    array.push(css,#6EE55C)
    array.push(css,#6CE65E)
    array.push(css,#6AE75F)
    array.push(css,#68E860)
    array.push(css,#66E962)
    array.push(css,#64EA63)
    array.push(css,#61EA64)
    array.push(css,#5FEB66)
    array.push(css,#5DEC67)
    array.push(css,#5BED68)
    array.push(css,#59EE6A)
    array.push(css,#57EF6B)
    array.push(css,#55EF6C)
    array.push(css,#53F06E)
    array.push(css,#51F16F)
    array.push(css,#4FF270)
    array.push(css,#4DF372)
    array.push(css,#4BF473)
    array.push(css,#48F474)
    array.push(css,#46F576)
    array.push(css,#44F677)
    array.push(css,#42F778)
    array.push(css,#40F87A)
    array.push(css,#3EF97B)
    array.push(css,#3CF97C)
    array.push(css,#3AFA7E)
    array.push(css,#38FB7F)
    array.push(css,#36FC80)
    array.push(css,#34FD82)
    array.push(css,#32FE83)
    array.push(css,#30FF85)
//----
filt(x)=>
    acc = 0.
    for i = 0 to length-1
        acc := acc + x[i]*array.get(b,i)
    acc/array.sum(b)
//----
src_filt = filt(src) 
dev = ta.sma(math.abs(src-src_filt),length)*mult
upper = src_filt + dev
lower = src_filt - dev
//----
crosshigh = ta.cross(high,upper)
crosslow = ta.cross(low,lower)
os := crosshigh ? 1 : crosslow ? 0 : os[1]
ext = os*upper+(1-os)*lower
//----
os_css = ta.rsi(src_filt,length)/100
ext_css = os == 1 ? #30FF85 : #ff1100
plot(src_filt,"MA",show ? na : array.get(css,math.round(os_css*199)),2,editable=false)
plot(show_ext ? ext : na,"Extremities",ta.change(os) ? na : ext_css,2,editable=false)
//----
var float h = na
var float l = na
var float c = na
if show
    h := filt(high)
    l := filt(low)
    c := filt(src)
ohlc_os = ta.rsi(c,length)/100
ohlc_css = array.get(css,math.round(ohlc_os*199))
plotcandle(math.avg(c[1],c[2]),h,l,c,"Smooth Candles",
  show ? ohlc_css : na,show ? #434651 : na,
  bordercolor=na,editable=false)
```
