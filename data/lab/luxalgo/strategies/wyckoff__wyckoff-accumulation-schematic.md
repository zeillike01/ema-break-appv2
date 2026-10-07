---
strategy_name: "Wyckoff accumulation schematic"
slug: "wyckoff-accumulation-schematic"
family: "wyckoff"
source_url: "https://www.luxalgo.com/library/concept/wyckoff-accumulation-schematic/"
quality_tier: "Tier 1"
direction: "Long"
source_confidence: "explicit"
---

# Wyckoff accumulation schematic

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/wyckoff-accumulation-schematic/
- **Family:** wyckoff
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Long |
| Asset Class | not specified |
| Timeframe | intraday (as referenced; default to 1H for backtest) |
| Indicators | Wyckoff accumulation schematic |
| Parameters | not specified |

## Entry Rules

**Long:**
- As an entry framework: the classic long entries are the spring or test in phase C and the LPS or back-up in phase D after a sign of strength, with stops beneath the relevant low.
- For target estimation: traditional practice takes point-and-figure counts across the completed range to project how far markup might carry, treated as a rough objective rather than a promise.
- With wave measurement: Wyckoff Wave & Volume Studies quantify the rally-versus-reaction comparison, putting numbers on whether buying waves are starting to dominate.

**Short:**
not specified

## Exit Rules

**Long:**
- As an entry framework: the classic long entries are the spring or test in phase C and the LPS or back-up in phase D after a sign of strength, with stops beneath the relevant low.
- For target estimation: traditional practice takes point-and-figure counts across the completed range to project how far markup might carry, treated as a rough objective rather than a promise.

**Short:**
not specified

## Risk Management

- **Stop Loss:**
- As an entry framework: the classic long entries are the spring or test in phase C and the LPS or back-up in phase D after a sign of strength, with stops beneath the relevant low.
- **Take Profit:**
not specified
- **Trade Management:**
- Across timeframes: the sequence appears fractally, so an intraday accumulation range can form the LPS of a larger structure, and reading both scales together sharpens timing.
- **Position Sizing:**
not specified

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
- Fields marked "not specified" (asset class, indicator parameters, session filter, take-profit) are absent from the source; see Backtest Assumptions for testable placeholders.
- Pine source via catalog search (wyckoff-accumulation-schematic); concept page remains the primary rule source.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: wyckoff-accumulation-schematic (via catalog search; concept has no directly linked implementation)

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo

//@version=6
indicator('Wyckoff Accumulation Schematic', 'Wyckoff Accumulation Schematic', overlay = true, max_labels_count = 500, max_lines_count = 500, max_boxes_count = 500)

//---------------------------------------------------------------------------------------------------------------------}
// Constants
//---------------------------------------------------------------------------------------------------------------------{
// state machine: scanning -> climax candidate (awaiting AR) -> phase A (awaiting ST) -> phase B -> phase C -> phase D
int SCAN    = -1
int WAIT_AR = 0
int WAIT_ST = 1
int PHASE_B = 2
int PHASE_C = 3
int PHASE_D = 4

int MAX_PIVOT_MEMORY = 100

GRP_STRUCT = 'Structure'
GRP_SIG    = 'Volume & Spread Signatures'
GRP_DASH   = 'Dashboard'
GRP_STYLE  = 'Style'

DASH_BG     = #161616
DASH_FRAME  = #2E2E2E
DASH_HEADER = #808080
DASH_TEXT   = #DBDBDB

//---------------------------------------------------------------------------------------------------------------------}
// Settings
//---------------------------------------------------------------------------------------------------------------------{
swingInput = input.int(5, 'Swing Length', minval = 2, maxval = 20, group = GRP_STRUCT
  , tooltip = 'Bars on each side required to confirm a swing high/low. Events defined by a reaction (AR, ST, tests, LPS) are labeled only once the swing that defines them is complete, so labels appear this many bars after the pivot.')

ctxLenInput = input.int(50, 'Downtrend Lookback', minval = 20, maxval = 300, group = GRP_STRUCT
  , tooltip = 'Bars used to establish the prior downtrend. A selling climax is only considered when price has declined over this window and is making the low of it — accumulation must start from an established markdown.')

trendMultInput = input.float(1.0, 'Downtrend Strength', minval = 0.25, step = 0.25, group = GRP_STRUCT
  , tooltip = 'Minimum decline over the lookback, normalized by ATR x sqrt(bars). Higher values demand a steeper markdown before a climax candidate is accepted.')

arWindowInput = input.int(20, 'Automatic Rally Window', minval = 5, maxval = 100, group = GRP_STRUCT
  , tooltip = 'Maximum bars after the selling climax candidate for the automatic rally to complete. If no qualifying rebound swing forms in time, the candidate is dropped and scanning resumes.')

arMultInput = input.float(2.0, 'AR Rally Strength (ATR)', minval = 0.5, step = 0.25, group = GRP_STRUCT
  , tooltip = 'Minimum height of the automatic rally above the climax low, in ATR multiples. The AR must be a sharp rebound — its high sets range resistance while the SC low sets range support.')

minBInput = input.int(10, 'Minimum Phase B Bars', minval = 0, maxval = 100, group = GRP_STRUCT
  , tooltip = 'Bars phase B must last before a phase C test (spring or higher-low test) is accepted. The cause needs time to build; Wyckoff treats phase B as open-ended.')

recoverInput = input.int(5, 'Spring Recovery / Breakdown Grace (bars)', minval = 1, maxval = 20, group = GRP_STRUCT
  , tooltip = 'Maximum consecutive closes below support tolerated as a spring undercut. Recovery back above support within this window grades the dip as a spring; closes persisting beyond it invalidate the schematic (the markdown resumed).')

confirmInput = input.int(2, 'Markup Confirmation Closes', minval = 1, maxval = 10, group = GRP_STRUCT
  , tooltip = 'Consecutive closes above range resistance required to confirm markup (phase E). Until markup confirms, every label on the structure remains provisional.')

zonePctInput = input.float(25, 'Boundary Zone %', minval = 5, maxval = 50, step = 5, group = GRP_STRUCT
  , tooltip = 'Depth of the tolerance zones around support and resistance, as a percentage of range height. Secondary tests and phase C tests must print inside the support zone; a sign of strength must press into the resistance zone or beyond.')

psLookInput = input.int(30, 'Preliminary Support Lookback', minval = 5, maxval = 200, group = GRP_STRUCT
  , tooltip = 'Bars before the selling climax scanned for preliminary support: the most recent swing low holding above the climax low on above-average volume. If none is found the PS label is skipped — real ranges may blur or skip events.')

volLenInput = input.int(20, 'Volume / Spread Baseline', minval = 5, maxval = 200, group = GRP_SIG
  , tooltip = 'Length of the moving averages used as the reference for relative volume and relative spread (bar range). Climactic, expanding and quiet readings are all measured against these baselines.')

atrLenInput = input.int(14, 'ATR Length', minval = 5, maxval = 100, group = GRP_SIG
  , tooltip = 'Average True Range length used to normalize the downtrend strength test and the automatic rally height.')

climaxMultInput = input.float(2.0, 'Climactic Volume x', minval = 1.0, step = 0.25, group = GRP_SIG
  , tooltip = 'Volume multiple of the baseline that qualifies as climactic. Used for the selling climax and to separate light-volume springs (labeled immediately) from heavy-volume undercuts (which must pass a low-volume test before earning the spring label).')

wideMultInput = input.float(1.5, 'Wide Spread x', minval = 1.0, step = 0.25, group = GRP_SIG
  , tooltip = 'Bar-range multiple of the baseline that qualifies as wide spread. The selling climax needs a wide flush; a sign of strength needs expanding spread on the rally.')

sosVolMultInput = input.float(1.5, 'SOS Volume x', minval = 1.0, step = 0.25, group = GRP_SIG
  , tooltip = 'Minimum relative volume for a sign of strength — the phase D rally pressing or breaking range resistance must travel on expanding volume.')

lowVolMultInput = input.float(0.8, 'Quiet Volume x', minval = 0.1, maxval = 1.5, step = 0.05, group = GRP_SIG
  , tooltip = 'Maximum relative volume for quiet events: phase C tests, last points of support and the back-up. Declines that dry up relative to the baseline are the constructive tell of accumulation.')

showDashInput = input.bool(true, 'Show Phase Dashboard', group = GRP_DASH
  , tooltip = 'Display a dashboard with the current phase, the event checklist (PS, SC, AR, ST, Spring/Test, SOS, LPS/BU), the schematic variant, supply evidence, and the sequencing caveats.')

dashLocInput = input.string('Top Right', 'Location', options = ['Top Right', 'Top Left', 'Bottom Right', 'Bottom Left'], group = GRP_DASH
  , tooltip = 'Position of the phase dashboard on the chart.')

dashSizeInput = input.string('Small', 'Size', options = ['Tiny', 'Small', 'Normal'], group = GRP_DASH
  , tooltip = 'Text size of the phase dashboard.')

bullColorInput = input.color(#089981, 'Bullish Events', group = GRP_STYLE
  , tooltip = 'Color for events confirming demand: spring, tests, signs of strength, LPS/back-up, markup, and the later phase zones.')

bearColorInput = input.color(#f23645, 'Climactic / Bearish', group = GRP_STYLE
  , tooltip = 'Color for the selling climax, the early phase zones, and an invalidated structure resolving downward.')

neutralColorInput = input.color(#787b86, 'Structural / Neutral', group = GRP_STYLE
  , tooltip = 'Color for structural events (PS, AR, ST) and for faded structures whose labels no longer apply.')

showZonesInput = input.bool(true, 'Phase Zones', group = GRP_STYLE
  , tooltip = 'Shade the range with one zone per phase (A through D), lettered as the schematic unfolds. Zone tint graduates from the climactic side toward the markup side.')

showEventsInput = input.bool(true, 'Event Labels', group = GRP_STYLE
  , tooltip = 'Label the schematic events on the chart: PS, SC, AR, ST, Spring, Test, SOS, LPS, BU and markup. Labels are placed only after the reaction that defines them is complete.')

showRangeInput = input.bool(true, 'Range Boundaries', group = GRP_STYLE
  , tooltip = 'Draw support (SC low) and resistance (AR high) as the range boundaries. Dashed while the structure is provisional, solid once markup confirms it.')

showTargetInput = input.bool(true, 'Markup Target Projection', group = GRP_STYLE
  , tooltip = 'Once markup confirms, project a rough objective one range-height above resistance — a simple proxy for the traditional point-and-figure count across the cause, to be treated as an estimate rather than a promise.')

//---------------------------------------------------------------------------------------------------------------------}
// Functions
//---------------------------------------------------------------------------------------------------------------------{
phaseColor(int idx) =>
    color.from_gradient(idx, 0, 4, bearColorInput, bullColorInput)

mark(bool done) =>
    done ? '✓' : '—'

dashLocation(string s) =>
    switch s
        'Top Right'    => position.top_right
        'Top Left'     => position.top_left
        'Bottom Right' => position.bottom_right
        =>                position.bottom_left

dashTextSize(string s) =>
    switch s
        'Tiny'   => size.tiny
        'Normal' => size.normal
        =>          size.small

addEventLabel(array<label> arr, int b, float y, string txt, color col, bool up, string tip) =>
    if showEventsInput
        label l = label.new(b, y, txt, style = up ? label.style_label_up : label.style_label_down, color = #00000000, textcolor = col, size = size.small, tooltip = tip)
        array.push(arr, l)

startZone(array<box> arr, box prevBox, int leftBar, float top, float bot, int idx, string letter) =>
    box result = prevBox
    if showZonesInput
        if not na(prevBox)
            box.set_right(prevBox, leftBar)
        color pc = phaseColor(idx)
        result := box.new(leftBar, top, bar_index, bot, border_color = color.new(pc, 100), bgcolor = color.new(pc, 92), text = letter, text_size = size.small, text_color = color.new(pc, 25), text_halign = text.align_center, text_valign = text.align_top)
        array.push(arr, result)
    result

fadeStructure(array<label> lbls, array<box> bxs, array<line> lns) =>
    if array.size(lbls) > 0
        for i = 0 to array.size(lbls) - 1
            label.set_textcolor(array.get(lbls, i), color.new(neutralColorInput, 40))
    if array.size(bxs) > 0
        for i = 0 to array.size(bxs) - 1
            box b = array.get(bxs, i)
            box.set_bgcolor(b, color.new(neutralColorInput, 95))
            box.set_text_color(b, color.new(neutralColorInput, 55))
    if array.size(lns) > 0
        for i = 0 to array.size(lns) - 1
            line l = array.get(lns, i)
            line.set_color(l, color.new(neutralColorInput, 55))

//---------------------------------------------------------------------------------------------------------------------}
// Baselines & Pivot Memory
//---------------------------------------------------------------------------------------------------------------------{
float vol       = nz(volume)
float avgVol    = ta.sma(vol, volLenInput)
float avgSpread = ta.sma(high - low, volLenInput)
float atrVal    = ta.atr(atrLenInput)
float lowestCtx = ta.lowest(low, ctxLenInput)
float cumVol    = ta.cum(vol)
float plPrice   = ta.pivotlow(low, swingInput, swingInput)
float phPrice   = ta.pivothigh(high, swingInput, swingInput)

bool  hasVol    = cumVol > 0
float relVol    = hasVol and avgVol > 0 ? vol / avgVol : 1.0
float relSpread = avgSpread > 0 ? (high - low) / avgSpread : 1.0

float ctxAnchor   = close[ctxLenInput]
float declineNorm = na(ctxAnchor) or na(atrVal) or atrVal <= 0 ? 0.0 : (ctxAnchor - close) / (atrVal * math.sqrt(ctxLenInput))
bool  downtrendOk = declineNorm >= trendMultInput

// pivot-bar readings (offset by the confirmation lag)
float plVolAbs = nz(volume[swingInput])
float plAvgVol = avgVol[swingInput]
float plRvol   = hasVol and plAvgVol > 0 ? plVolAbs / plAvgVol : 1.0

// rolling memory of confirmed swing lows, used to locate preliminary support behind the climax
var array<int>   plBars  = array.new<int>()
var array<float> plLows  = array.new<float>()
var array<float> plRvols = array.new<float>()

if not na(plPrice)
    array.push(plBars, bar_index - swingInput)
    array.push(plLows, plPrice)
    array.push(plRvols, plRvol)
    if array.size(plBars) > MAX_PIVOT_MEMORY
        array.shift(plBars)
        array.shift(plLows)
        array.shift(plRvols)

//---------------------------------------------------------------------------------------------------------------------}
// Structure State
//---------------------------------------------------------------------------------------------------------------------{
var int    phase        = SCAN
var int    scBar        = na
var float  scLow        = na
var float  scVol        = na
var float  scRelVol     = na
var int    arBar        = na
var float  rangeTop     = na
var float  rangeBot     = na
var int    bStartBar    = na
var int    lastPlBar    = na
var bool   psFound      = false
var bool   sprung       = false
var bool   springLabeled = false
var bool   springPending = false
var float  springLow    = na
var int    springBar    = na
var bool   undercutLive = false
var float  sprCandLow   = na
var int    sprCandBar   = na
var float  sprCandRelVol = na
var float  phaseCLow    = na
var int    stCount      = 0
var int    testCount    = 0
var int    sosCount     = 0
var int    lpsCount     = 0
var int    buCount      = 0
var bool   cSkipped     = false
var bool   sosArmed     = true
var bool   jumpedCreek  = false
var int    variantNum   = 0
var int    aboveCnt     = 0
var int    belowCnt     = 0
var float  lastTestRelVol = na
var float  lastSupportLow = na
var string statusTxt    = 'Scanning for a selling climax'
var string phaseTxt     = 'Scanning'
var int    phaseIdxDisp = -1

var box  zoneBox = na
var line supLine = na
var line resLine = na
var array<label> structLabels = array.new<label>()
var array<box>   structBoxes  = array.new<box>()
var array<line>  structLines  = array.new<line>()

float rangeH = not na(rangeTop) and not na(rangeBot) ? rangeTop - rangeBot : na
float zoneW  = not na(rangeH) ? rangeH * zonePctInput / 100 : na

// per-bar event flags
bool scCandEvt = false
bool rangeEvt  = false
bool stEvt     = false
bool springEvt = false
bool testEvt   = false
bool sosEvt    = false
bool lpsEvt    = false
bool markupEvt = false
bool failEvt   = false
bool doReset   = false

//---------------------------------------------------------------------------------------------------------------------}
// Schematic State Machine
//---------------------------------------------------------------------------------------------------------------------{
if phase == SCAN
    // 1. an established downtrend flushing into new lows on wide spread and climactic volume — SC candidate
    bool scSig = downtrendOk and low <= lowestCtx and relSpread >= wideMultInput and (not hasVol or relVol >= climaxMultInput) and close < nz(close[1], close)
    if scSig
        phase        := WAIT_AR
        scBar        := bar_index
        scLow        := low
        scVol        := vol
        scRelVol     := relVol
        scCandEvt    := true
        phaseTxt     := 'A? — climax candidate'
        phaseIdxDisp := 0
        statusTxt    := 'Climax candidate — awaiting the automatic rally'

else if phase == WAIT_AR
    // the low may still shift while the flush completes
    if low < scLow
        scLow := low
        if relSpread >= wideMultInput and (not hasVol or relVol >= climaxMultInput)
            scBar    := bar_index
            scVol    := vol
            scRelVol := relVol
    // 2. the automatic rally: first confirmed swing high rebounding sharply off the climax low
    if not na(phPrice) and bar_index - swingInput > scBar and phPrice - scLow >= arMultInput * atrVal
        rangeTop := phPrice
        rangeBot := scLow
        arBar    := bar_index - swingInput
        phase    := WAIT_ST
        rangeEvt := true
        // locate preliminary support behind the climax: nearest swing low above the SC low on above-average volume
        int   psBar = -1
        float psLow = na
        if array.size(plBars) > 0
            for i = 0 to array.size(plBars) - 1
                int pvB = array.get(plBars, i)
                if pvB < scBar and scBar - pvB <= psLookInput
                    float pvL = array.get(plLows, i)
                    if pvL > scLow and array.get(plRvols, i) >= 1.0
                        psBar := pvB
                        psLow := pvL
        psFound := psBar >= 0
        // phase A events are labeled now that the reaction defining them (the AR) is complete
        if psFound
            addEventLabel(structLabels, psBar, psLow, 'PS', neutralColorInput, true, 'Preliminary support — the first attempt to stem the decline on rising volume, ahead of the climax.')
        addEventLabel(structLabels, scBar, scLow, 'SC', bearColorInput, true, 'Selling climax — wide-spread, climactic-volume flush ending the markdown. Its low sets range support.')
        addEventLabel(structLabels, arBar, rangeTop, 'AR', neutralColorInput, false, 'Automatic rally — the sharp rebound off the climax. Its high sets range resistance.')
        if showRangeInput
            supLine := line.new(scBar, rangeBot, bar_index, rangeBot, color = bullColorInput, style = line.style_dashed)
            resLine := line.new(arBar, rangeTop, bar_index, rangeTop, color = bearColorInput, style = line.style_dashed)
            array.push(structLines, supLine)
            array.push(structLines, resLine)
        zoneBox      := startZone(structBoxes, zoneBox, psFound ? psBar : scBar, rangeTop, rangeBot, 0, 'A')
        phaseTxt     := 'A — stopping the decline'
        phaseIdxDisp := 0
        statusTxt    := 'Range defined — awaiting the secondary test'
    else if bar_index - scBar > arWindowInput
        // no sharp rebound in time: not a climax that mattered
        doReset   := true
        phaseTxt  := 'Scanning'
        phaseIdxDisp := -1
        statusTxt := 'Climax candidate expired without an automatic rally'

else if phase == WAIT_ST
    // 3. the secondary test: a lower-volume retest of the climax area completes phase A
    if not na(plPrice)
        int stBar = bar_index - swingInput
        if stBar > arBar and plPrice <= rangeBot + zoneW and plPrice >= rangeBot - zoneW and close >= rangeBot and (not hasVol or plVolAbs < scVol)
            addEventLabel(structLabels, stBar, plPrice, 'ST', neutralColorInput, true, 'Secondary test — retest of the climax low on volume below the SC. Completes phase A; phase B builds the cause.')
            lastPlBar      := stBar
            lastSupportLow := plPrice
            lastTestRelVol := plRvol
            stCount        := 1
            phase          := PHASE_B
            bStartBar      := stBar
            stEvt          := true
            zoneBox        := startZone(structBoxes, zoneBox, stBar, rangeTop, rangeBot, 1, 'B')
            phaseTxt       := 'B — building cause'
            phaseIdxDisp   := 1
            statusTxt      := 'Phase B — tracking tests while the cause builds'

else
    // active range: phases B, C, D
    int barsInB = bar_index - bStartBar

    // spring tracking — an undercut of support that must recover quickly (phases B and C)
    if phase <= PHASE_C and not sprung
        if low < rangeBot
            if not undercutLive
                undercutLive   := true
                sprCandLow     := low
                sprCandBar     := bar_index
                sprCandRelVol  := relVol
            else if low < sprCandLow
                sprCandLow    := low
                sprCandBar    := bar_index
                sprCandRelVol :
// ... [truncated at 20000 chars]
```
