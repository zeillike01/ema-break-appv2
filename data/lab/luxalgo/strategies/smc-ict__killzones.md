---
strategy_name: "killzones"
slug: "killzones"
family: "smc-ict"
source_url: "https://www.luxalgo.com/library/concept/killzones/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# killzones

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/killzones/
- **Family:** smc-ict
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | intraday (as referenced; default to 1H for backtest) |
| Indicators | ICT Killzones Toolkit; ICT Killzones |
| Parameters | not specified |

## Entry Rules

**Long:**
- As a time filter on entry models: many traders only take a setup, such as an optimal trade entry retracement or a fair value gap return, when it prints inside a killzone, on the logic that a level without participation behind it is just a line on the chart.

**Short:**
not specified (mirror of long rules; source describes long side explicitly)

## Exit Rules

**Long:**
- To frame the daily narrative: Asia builds the range, London runs one side of it, New York continues or reverses. Reading the day as one accumulation–manipulation–distribution cycle pinned to the killzones is the classic template.
- To pre-select targets: the highs and lows each window leaves behind become session liquidity for the next one, so traders project the Asian range or the London extreme forward as the draw for New York.

**Short:**
- To frame the daily narrative: Asia builds the range, London runs one side of it, New York continues or reverses. Reading the day as one accumulation–manipulation–distribution cycle pinned to the killzones is the classic template.
- To pre-select targets: the highs and lows each window leaves behind become session liquidity for the next one, so traders project the Asian range or the London extreme forward as the draw for New York.

## Risk Management

- **Stop Loss:**
- As a time filter on entry models: many traders only take a setup, such as an optimal trade entry retracement or a fair value gap return, when it prints inside a killzone, on the logic that a level without participation behind it is just a line on the chart.
- To pre-select targets: the highs and lows each window leaves behind become session liquidity for the next one, so traders project the Asian range or the London extreme forward as the draw for New York.
- **Take Profit:**
not specified
- **Trade Management:**
- As a time filter on entry models: many traders only take a setup, such as an optimal trade entry retracement or a fair value gap return, when it prints inside a killzone, on the logic that a level without participation behind it is just a line on the chart.
- As scaffolding for named time models: the Silver Bullet trades fixed one-hour windows (3–4 am, 10–11 am and 2–3 pm New York) that sit inside or beside the killzones, and ICT macros mark discrete ~20-minute delivery windows inside and around them.
- **Position Sizing:**
not specified

## Filters
- **Session:** killzone, on the logic that a level without participation behind it is just a line on the chart

## Data Requirements
OHLCV bars on the traded timeframe with session timestamps; volume where referenced.

## Backtest Assumptions
> Placeholder values ONLY - not part of the source strategy.

- Timeframe: 1H
- Stop Loss: 1.5 x ATR(14) (fallback where source silent)
- Take Profit: 2 x risk (assumed)
- Position Sizing: 1% account risk per trade (assumed)
- Fees/Slippage: 0.05% per side (assumed)

## Extraction Notes
- Direction not stated in source; spec defaults to Both for backtestability.
- Fields marked "not specified" (asset class, indicator parameters, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Short rules mirrored from long description; source details long side.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: ict-killzones-toolkit

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator("ICT Killzones Toolkit", 'ICT Killzones Toolkit', true, max_lines_count  = 500, max_labels_count = 500, max_boxes_count  = 500, max_bars_back = 500)

//------------------------------------------------------------------------------
//Settings
//-----------------------------------------------------------------------------{

disp    = display.all - display.status_line

kzGR    = 'Killzones'
asSH    = input.bool(true, '', inline = 'asia', group = kzGR)
asST    = input.string('Asian', '', inline = 'asia', group = kzGR, display = disp)
asS     = input.session('2000-0000', '', inline = 'asia', group = kzGR, display = disp)
asC     = input.color(color.new(#e91e63, 90), '', inline = 'asia', group = kzGR)

ldnOSH  = input.bool(true, '', inline = 'ldno', group = kzGR)
ldnOST  = input.string('London', '', inline = 'ldno', group = kzGR, display = disp)
ldnOS   = input.session('0200-0500', '', inline = 'ldno', group = kzGR, display = disp)
ldnOC   = input.color(color.new(#00bcd4, 90), '', inline = 'ldno', group = kzGR)

nySH    = input.bool(true, '', inline = 'nyam', group = kzGR)
nyST    = input.string('New York AM', '', inline = 'nyam', group = kzGR, display = disp)
nyS     = input.session('0830-1100', '', inline = 'nyam', group = kzGR, display = disp)
nyC     = input.color(color.new(#ff5d00, 90), '', inline = 'nyam', group = kzGR)

ldnCSH  = input.bool(true, '', inline = 'nypm', group = kzGR)
ldnCST  = input.string('New York PM', '', inline = 'nypm', group = kzGR, display = disp)
ldnCS   = input.session('1330-1600', '', inline = 'nypm', group = kzGR, display = disp)
ldnCC   = input.color(color.new(#2157f3, 90), '', inline = 'nypm', group = kzGR)

kzMML   = input.bool(true, 'Killzone Lines : Top/Bottom', inline = 'LN', group = kzGR)
kzML    = input.bool(false, 'Mean', inline = 'LN', group = kzGR)
kzLE    = input.bool(true, 'Extend Top/Bottom', inline = 'LN', group = kzGR)
kzLB    = input.bool(true, 'Killzone Labels', group = kzGR)
kzSH    = input.int(15, 'Display Killzones within Timeframes Up To', options = [1, 3, 5, 15, 30, 45, 60], group = kzGR, display = disp)
dwmO    = input.string('None', 'Open Price of', options = ['Killzones', 'the Day', 'the Week', 'the Month', 'None'], inline = 'OP', group = kzGR, display = disp)
dwmS    = input.bool(true, 'Separator', inline = 'OP', group = kzGR)
dwmC    = input.color(color.new(color.gray, 89), '', inline = 'OP', group = kzGR)
dwmL    = input.bool(true, 'Label', inline = 'OP', group = kzGR)

obbGR   = 'Order Blocks & Breaker Blocks'
obSH    = input.bool(true, 'Order Blocks | Breaker Blocks', inline = 'OB', group = obbGR)
bbSH    = input.bool(false, '', inline = 'OB', group = obbGR)

obbLN   = input.int(5, 'Swing Detection Length', minval = 3, group = obbGR, display = disp)
obbMT   = input.string('Closing Price', 'Mitigation Price', options = ['Closing Price', 'Wick'], group = obbGR, display = disp)
obbMP   = obbMT == 'Closing Price'
useBody = input.bool(false, 'Use Candle Body in Detection', group = obbGR)
obbR    = input.bool(true, 'Remove Mitigated Order Blocks & Breaker Blocks', group = obbGR)
extTT   = 'In this context, "extend" refers to the action of projecting or elongating the visual objects beyond the boundaries of the killzones.'
obbEX   = input.bool(true, 'Extend Order Blocks & Breaker Blocks', group = obbGR, tooltip = extTT)
obbSH   = input.string('First', 'Display Order Blocks & Breaker Blocks', options = ['All', 'First', 'Last'], group = obbGR, display = disp)

bullOC  = input.color(color.new(#2157f3, 80), 'Order Blocks  : Bullish', inline = 'OBC', group = obbGR)
bearOC  = input.color(color.new(#ff5d00, 80), 'Bearish', inline = 'OBC', group = obbGR)
bullBC  = input.color(color.new(#ff1100, 80), 'Breaker Blocks : Bullish', inline = 'BBC', group = obbGR)
bearBC  = input.color(color.new(#0cb51a, 80), 'Bearish', inline = 'BBC', group = obbGR)
obbTX   = input.bool(true, 'Show Order Blocks & Breaker Blocks Text', group = obbGR)

mssGR   = 'Market Structure Shifts'
mssSH   = input.bool(false, 'Market Structure Shifts', group = mssGR)
mssLN   = input.int(7, "Detection Length", minval = 1, group = mssGR, display = disp)
mssDO   = input.string('First', 'Display Market Structure Shifts', options = ['All', 'First', 'Last'], group = mssGR, display = disp)
ppLCB   = input.color(color.new(color.teal, 0), 'Market Structure Shifts : Bullish', inline = 'MSS', group = mssGR)
ppLCS   = input.color(color.new(color.red, 0), 'Bearish', inline = 'MSS', group = mssGR)
mssTX   = input.bool(true, 'Show Market Structure Shifts Text', group = mssGR)

fvgGR   = 'Fair Value Gaps'
fvgSH   = input.bool(true, 'Fair Value Gaps', group = fvgGR)
fvgTT   = 'The script showcases fair value gaps that exceed a predetermined length calculated by multiplying the fixed-average true range (ATR) value by the option\'s value.\n\n' + 
           'The option value set to 0 means no filtering is applied.\n\n' + 
           'Remark: No filtering will be implemented for the initial 144 candles based on the fixed-length ATR, as the ATR value won\'t be available during this period.'
fvgTH   = input.float(1.2, 'Fair Value Gap Width Filter', minval = 0, step = .1, tooltip = fvgTT, group = fvgGR, display = disp)
fvgR    = input.bool(true, 'Remove Mitigated Fair Value Gaps', group = fvgGR)
fvgE    = input.bool(true, 'Extend Fair Value Gaps', group = fvgGR, tooltip = extTT)
fvgDO   = input.string('First', 'Display Fair Value Gaps', options = ['All', 'First', 'Last'], group = fvgGR, display = disp)
fvgBC   = input.color(color.new(#4caf50, 80), 'Bullish Imbalance', group = fvgGR)
fvgSC   = input.color(color.new(color.red, 80), 'Bearish Imbalance', group = fvgGR)
fvgTX   = input.bool(true, 'Show Fair Value Gaps Text', group = fvgGR)

//-----------------------------------------------------------------------------}
// User Defined Types
//-----------------------------------------------------------------------------{

type bar
    float o = open
    float h = high
    float l = low
    float c = close
    int   t = time
    int   i = bar_index
    
type OB
    float top  = na
    float btm  = na
    int   obI  = bar_index
    box   bxOB
    bool  ext  = true

type BB
    box   bxOB
    box   bxBB
    bool  ext  = true
    bool  bb   = false
    int   bbI  = na
    int   lst  = na

type swing
    float y = na
    int   i = na
    bool  x = false

type pivotPoint
    float  h
    int    hi
    bool   hx 

    float  l
    int    li
    bool   lx

type KZ
    line  lnT
    line  lnM
    line  lnB
    line  lnO
    label lb
    label lbO

type DWM
    line  ln
    label lb

type MSS
    line  ln
    box   bx

type FVG
    box   bx
    bool  e

//-----------------------------------------------------------------------------}
// Variables
//-----------------------------------------------------------------------------{

bar b = bar.new()

tfM = timeframe.multiplier

nyam    = not na(time(timeframe.period, nyS  , 'UTC-5')) and nySH   and tfM <= kzSH
ldnO  = not na(time(timeframe.period, ldnOS, 'UTC-5')) and ldnOSH and tfM <= kzSH
ldnC  = not na(time(timeframe.period, ldnCS, 'UTC-5')) and ldnCSH and tfM <= kzSH
asian = not na(time(timeframe.period, asS  , 'UTC-5')) and asSH   and tfM <= kzSH

inKZ  = nyam or ldnO or ldnC or asian
var KZ kz = KZ.new()

var DWM dwm = DWM.new()

var bOB = array.new<OB>(0)
var aOB = array.new<OB>(0)

var bBB = array.new<BB>(0)
var aBB = array.new<BB>(0)

var bLS = array.new_int()
var aLS = array.new_int()


var bMSS = array.new<MSS>(0)
var aMSS = array.new<MSS>(0)

var pivotPoint pp = pivotPoint.new()
var shift = 0

var bFVG = array.new<FVG>(0)//FVG.new(array.new <box>  (na))
var aFVG = array.new<FVG>(0)//FVG.new(array.new <box>  (na))
fvgATR = nz(ta.atr(144)) * fvgTH
//var bool last = na 

//-----------------------------------------------------------------------------}
// Functions / Methods
//-----------------------------------------------------------------------------{

swings(_l)=>
    var os = 0
    var swing top = swing.new(na, na)
    var swing btm = swing.new(na, na)
    
    upper = ta.highest(_l)
    lower = ta.lowest(_l)

    os := high[_l] > upper ? 0 : low[_l] < lower ? 1 : os

    if os == 0 and os[1] != 0
        top := swing.new(high[_l], bar_index[_l])
    
    if os == 1 and os[1] != 1
        btm := swing.new(low[_l], bar_index[_l])

    [top, btm]

method killzones(KZ _id, _s, _kz, _o, _h, _l, _c, _t, _cr, _tx, _mml, _ml, _lb, _le, _ol, _olC, _olL, areaCss)=>
    var float max = na, var float mid = na, var float min = na 
    var int sbT = na, var bool xt = na, var bool xb = na
    var box area = na
    var tC = color.rgb(color.r(_cr), color.g(_cr), color.b(_cr))
    
    if _s and not _s[1]
        max := _h
        sbT := _t
        min := _l
        mid := math.avg(max, min)
        area := box.new(bar_index, max, bar_index, min, na, bgcolor = areaCss)

        if _mml
            _id.lnT := line.new(sbT, max, sbT, max, xloc.bar_time, color = tC)//, xt := true
            _id.lnB := line.new(sbT, min, sbT, min, xloc.bar_time, color = tC)//, xb := true

        if _ml
            _id.lnM := line.new(sbT, mid, sbT, mid, xloc.bar_time, color = tC, style = line.style_dotted)
        
        if _ol
            _id.lnO := line.new(sbT, _o, sbT, _o, xloc.bar_time, color = color.new(_olC, 0), style = line.style_dotted)

            if _olL
                _id.lbO := label.new(sbT, _o, 'KZO(' + str.tostring(_o, format.mintick) + ')', xloc.bar_time, color = color(na), style = label.style_label_left, textcolor = color.new(_olC, 0), size = size.tiny)

        if _lb
            _id.lb := label.new(sbT, max, _tx, xloc.bar_time, color = #ffffff00, style = label.style_label_down, textcolor = tC, size = size.small)
    
    if _s
        max := math.max(_h, max)
        min := math.min(_l, min)
        mid := math.avg(max, min)
        xt := true
        xb := true

        area.set_top(max)
        area.set_rightbottom(bar_index, min)

        if _lb
            label.set_x(_id.lb, int(math.avg(_t, sbT))), label.set_y(_id.lb, max)

        if _mml
            _id.lnT.set_y1(max), _id.lnT.set_xy2(_t, max)
            _id.lnB.set_y1(min), _id.lnB.set_xy2(_t, min)
        
        if _ml
            _id.lnM.set_y1(mid), _id.lnM.set_xy2(_t, mid)
        
        if _ol 
            _id.lnO.set_x2(_t)

            if _olL
                _id.lbO.set_x(_t)
    
    if not _s and _le and not _kz

        if _mml
            if xt 
                if _h < _id.lnT.get_y1()
                    _id.lnT.set_x2(_t)
                else 
                    _id.lnT.set_x2(_t)
                    xt := false

            if xb
                if _l > _id.lnB.get_y1()
                    _id.lnB.set_x2(_t)
                else 
                    _id.lnB.set_x2(_t)
                    xb := false

        if _ml
            _id.lnM.set_x2(_t)

method pDWM(DWM _id, _tC, _t, _o, _cl, _lbTX, _olL) =>
    if _tC
        _id.lb.delete()
        _id.ln := line.new(_t, _o, _t, _o, xloc.bar_time, extend.none, color.new(_cl, 0), line.style_dotted, 1)

        if _olL
            _id.lb := label.new(_t, _o, _lbTX + '(' + str.tostring(_o, format.mintick) + ')', xloc.bar_time, yloc.price, color(na), label.style_label_left, color.new(_cl, 0), size.tiny)
    else
        _id.ln.set_x2(_t)

        if _olL
            _id.lb.set_x(_t)
        na

pOBB(_s, _o, _h, _l, _c, _i, _t, _st, _sb, _mx, _mn, _cOBb, _cBBb, _cOBa, _cBBa, _obS, _bbS, _obbM, _obbTX, _obbE, _obbD, _obbR) => 

    var int sbI = 0, var bool xb = na, var bool xa = na//, var bool zb = na

    if _s and not _s[1]
        sbI := _i, xb := true, xa := true//, zb := true
        
        if _obbE
            if bOB.size() > 0
                for i = bOB.size() - 1 to 0
                    bOB.remove(i)

            if aOB.size() > 0
                for i = aOB.size() - 1 to 0
                    aOB.remove(i)

            if bBB.size() > 0
                for i = bBB.size() - 1 to 0
                    bBB.remove(i)

            if aBB.size() > 0
                for i = aBB.size() - 1 to 0
                    aBB.remove(i)

    if _s
        if _c[1] > _st.y and not _st.x and _st.i >= sbI
            _st.x := true

            minima = _mx[1]
            maxima = _mn[1]
            sBT = _t[1]

            for i = 1 to (_i - _st.i) - 1
                minima := math.min(_mn[i], minima)
                maxima := minima == _mn[i] ? _mx[i] : maxima
                sBT := minima == _mn[i] ? _t[i] : sBT
            
            bOB.unshift(OB.new(maxima, minima, sBT, 
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time, text = _obbTX ? 'OB' : '', text_size = size.tiny, text_halign = text.align_center, text_valign = text.align_center, text_color = color.new(_cOBb, 0)))) 
            bBB.unshift(BB.new(
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time), 
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time, text = _obbTX ? 'BB' : '', text_size = size.tiny, text_halign = text.align_center, text_valign = text.align_center, text_color = color.new(_cBBb, 0))))

        if _c[1] < _sb.y and not _sb.x and _st.i >= sbI 
            _sb.x := true

            minima = _mn[1]
            maxima = _mx[1]
            sBT = _t[1]

            for i = 1 to (_i - _sb.i) - 1
                maxima := math.max(_mx[i], maxima)
                minima := maxima == _mx[i] ? _mn[i] : minima
                sBT := maxima == _mx[i] ? _t[i] : sBT

            aOB.unshift(OB.new(maxima, minima, sBT, 
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time, text = _obbTX ? 'OB' : '', text_size = size.tiny, text_halign = text.align_center, text_valign = text.align_center, text_color = color.new(_cOBa, 0)))) 
            aBB.unshift(BB.new(
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time), 
                         box.new(na, na, na, na, color(na), xloc = xloc.bar_time, text = _obbTX ? 'BB' : '', text_size = size.tiny, text_halign = text.align_center, text_valign = text.align_center, text_color = color.new(_cBBa, 0))))

    if _obbE ? true : _s

        if bOB.size() > 0
            for i = bOB.size() - 1 to 0
                ob = bOB.get(i)
                bb = bBB.get(i)

                if _obbR 
                    if not ob.ext
                        ob.bxOB.delete()

                    if not bb.ext
                        bb.bxOB.delete(), bb.bxBB.delete()

                if not bb.bb 
                    if _obS and (_obbD == 'First' ? i == bOB.size() - 1 : true)
                        ob.bxOB.set_lefttop(ob.obI, ob.top)
                        ob.bxOB.set_rightbottom(_t, ob.btm)
                        ob.bxOB.set_bgcolor((_obbD == 'Last' ? i == 0 ? _cOBb : color(na): _cOBb))
                        ob.bxOB.set_text_color((_obbD == 'Last' ? i == 0 ? color.new(_cOBb, 0) : color(na): color.new(_cOBb, 0)))

                    if math.min((_obbM ? _c[1] : _l[1]), _o[1]) < ob.btm
                        bb.bb := true

                        if _obS
                            ob.bxOB.set_right(_t[1])
                            ob.ext := false

                        if _bbS and xb
                            bb.bbI := _t[1]
                            bb.bxBB.set_lefttop(bb.bbI, ob.top)
                            bb.bxBB.set_rightbottom(_t, ob.btm)
                            bb.bxBB.set_bgcolor(_cBBb)

                            if not _obS or _obbR or not (_obbD == 'First' ? i == bOB.size() - 1 : true)
                                bb.bxOB.set_lefttop(ob.obI, ob.top)
                                bb.bxOB.set_rightbottom(bb.bbI, ob.btm)
                                bb.bxOB.set_bgcolor(color(na))
                                bb.bxOB.set_border_color(_cBBb)

                            if _obbD == 'First'
                                xb := false

                            if _obbD == 'Last'
                                bLS.push(bb.bbI)

                else
                    if (_obbM ? _c[1] : _h[1]) > ob.top
                        bb.ext := false

                    if _obS
                        ob.bxOB.set_bgcolor((_obbD == 'Last' ? i == 0 ? _cOBb : color(na): _cOBb))
                        ob.bxOB.set_text_color((_obbD == 'Last' ? i == 0 ? color.new(_cOBb, 0) : color(na): color.new(_cOBb, 0)))

                    if _bbS and bb.ext
                        bb.bxBB.set_right(_t)

                    if _bbS
                        if _obbD == 'Last' //and zb
                            if i != 0
                                bb.bxOB.set_lefttop(ob.obI, ob.top)
                                bb.bxOB.set_rightbottom(bb.bbI, ob.btm)
                                bb.bxOB.set_bgcolor(color(na))
                                bb.bxOB.set_border_color(_cBBb)

                            if bLS.max() != bb.bxBB.get_left()
                                bb.bxBB.set_bgcolor(color(na))
                                bb.bxBB.set_text_color(color(na))
                                bb.bxOB.set_border_color(color(na))

        //bLS.clear()

        if aOB.size() > 0
            for i = aOB.size() - 1 to 0
                ob = aOB.get(i)
                bb = aBB.get(i)

                if _obbR 
                    if not ob.ext
                        ob.bxOB.delete()

                    if not bb.ext
                        bb.bxOB.delete(), bb.bxBB.delete()

                if not bb.bb 
                    if _obS and (_obbD == 'First' ? i == aOB.size() - 1 : true)
                        ob.bxOB.set_lefttop(ob.obI, ob.top)
                        ob.bxOB.set_rightbottom(_t, ob.btm)
                        ob.bxOB.set_bgcolor((_obbD == 'Last' ? i == 0 ? _cOBa : color(na) : _cOBa))
                        ob.bxOB.set_text_color((_obbD == 'Last' ? i == 0 ? color.new(_cOBa, 0) : color(na): color.new(_cOBa, 0)))

                    if math.max((_obbM ? _c[1] : _h[1]), _o[1]) > ob.top
                        bb.bb := true

                        if _obS
                            ob.bxOB.set_right(_t[1])
                            ob.ext := false

                        if _bbS and xa
                            bb.bbI := _t[1]
                            bb.bxBB.set_lefttop(bb.bbI, ob.top)
                            bb.bxBB.set_rightbottom(_t, ob.btm)
                            bb.bxBB.set_bgcolor(_cBBa)

                            if not _obS or _obbR or not (_obbD == 'First' ? i == aOB.size() - 1 : true)
                                bb.bxOB.set_lefttop(ob.obI, ob.top)
                                bb.bxOB.set_rightbottom(bb.bbI, ob.btm)
                                bb.bxOB.set_bgcolor(color(na))
                                bb.bxOB.set_border_color(_cBBa)
                            
                            if _obbD == 'First'
                                xa := false

                            if _obbD == 'Last'
                                aLS.push(bb.bbI)
                else
                    if (_obbM ? _c[1] : _l[1]) < ob.btm
                        bb.ext := false

                    if _obS
                        ob.bxOB.set_bgcolor((_obbD == 'Last' ? i == 0 ? _cOBa : color(na): _cOBa))
                        ob.bxOB.set_text_color((_obbD == 'Last' ? i == 0 ? color.new(_cOBa, 0) : color(na): color.new(_cOBa, 0)))

                    if _bbS and bb.ext 
                        bb.bxBB.set_right(_t)
                    
                    if _bbS
                        if _obbD == 'Last'
                            if i != 0
                                bb.bxOB.set_lefttop(ob.obI, ob.top)
                                bb.bxOB.set_rightbottom(bb.bbI, ob.btm)
                          
// ... [truncated at 20000 chars; full source via library_get_source_code]
```
