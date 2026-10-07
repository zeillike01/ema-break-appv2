---
strategy_name: "regular bullish/bearish divergence"
slug: "regular-bullish-bearish-divergence"
family: "momentum"
source_url: "https://www.luxalgo.com/library/concept/regular-bullish-bearish-divergence/"
quality_tier: "Tier 1"
direction: "Both"
source_confidence: "explicit"
---

# regular bullish/bearish divergence

## Source
- **Library URL:** https://www.luxalgo.com/library/concept/regular-bullish-bearish-divergence/
- **Family:** momentum
- **Quality Tier:** Tier 1
- **Confidence:** explicit

## Specification

| Field | Value |
|---|---|
| Direction | Both |
| Asset Class | not specified |
| Timeframe | not specified |
| Indicators | RSI Divergence: Out-of-Sample Optimizer; HTF Reversal Divergences; RSI Candlestick Oscillator |
| Parameters | not specified |

## Entry Rules

**Long:**
- As an exit or risk-reduction cue: momentum failing to confirm a new extreme against an open position argues for tightening the stop or scaling out, even for traders who would never enter on divergence alone.
- As a filter stacked with triggers: many rule sets require divergence plus a structural event, typically a break of the swing that formed it, precisely because raw divergence fires early and often.

**Short:**
not specified (mirror of long rules; source describes long side explicitly)

## Exit Rules

**Long:**
- As an exit or risk-reduction cue: momentum failing to confirm a new extreme against an open position argues for tightening the stop or scaling out, even for traders who would never enter on divergence alone.

**Short:**
- As an exit or risk-reduction cue: momentum failing to confirm a new extreme against an open position argues for tightening the stop or scaling out, even for traders who would never enter on divergence alone.

## Risk Management

- **Stop Loss:**
- As an exit or risk-reduction cue: momentum failing to confirm a new extreme against an open position argues for tightening the stop or scaling out, even for traders who would never enter on divergence alone.
- **Take Profit:**
not specified
- **Trade Management:**
not specified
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
- Direction not stated in source; spec defaults to Both for backtestability.
- Fields marked "not specified" (asset class, timeframe, indicator parameters, session filter, take-profit, trade management) are absent from the source; see Backtest Assumptions for testable placeholders.
- Short rules mirrored from long description; source details long side.
- No explicit take-profit; Backtest Assumptions supply 2R.
- No timeframe stated; Backtest Assumptions default to 1H.
- No sizing rule; Backtest Assumptions use 1% risk/trade.

## Pine Script Source (if available)
Source indicator: rsi-divergence-out-of-sample-optimizer

```pine
// This work is licensed under a Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0) https://creativecommons.org/licenses/by-nc-sa/4.0/
// © LuxAlgo
//@version=6
indicator("RSI Divergence: Out-of-Sample Optimizer", "RSI Divergence: Out-of-Sample Optimizer", overlay=false)

//---------------------------------------------------------------------------------------------------------------------}
// Constants & Inputs
//---------------------------------------------------------------------------------------------------------------------{
var color DATA        = #DBDBDB
var color HEADERS     = #808080
var color BACKGROUND  = #161616
var color BORDERS     = #2E2E2E

string G_OPT = "Optimization & Backtest Ranges"
int is_start    = input.time(timestamp("2024-01-03"), "In-Sample Start", group=G_OPT)
int is_end      = input.time(timestamp("2024-12-31"), "In-Sample End", group=G_OPT)
int oos_start   = input.time(timestamp("2025-01-01"), "Out-of-Sample Start", group=G_OPT)
int oos_end     = input.time(timestamp("2025-12-31"), "Out-of-Sample End", group=G_OPT)

int min_len     = input.int(2, "Min RSI Period", minval=2, group=G_OPT)
int max_len     = input.int(50, "Max RSI Period", minval=2, group=G_OPT)
int step_len    = input.int(1, "Step Size", minval=1, group=G_OPT)
string opt_metric  = input.string("Net Profit", "Optimization Metric", options=["Net Profit", "Win Rate", "Profit Factor", "Drawdown", "Return / Drawdown", "Average Trade", "Gross Profit", "Total Trades", "Sharpe Ratio", "Z-Score (Dependency)"], group=G_OPT)
bool use_auto_oos = input.bool(true, "Auto-Select Best Period for OOS", group=G_OPT, tooltip="If unchecked, the script will use the Manual OOS Period instead of the best optimized one.")
int manual_oos    = input.int(14, "Manual OOS Period", minval=2, group=G_OPT, tooltip="Used during the OOS period if Auto-Select is disabled. Will snap to the closest simulated period if it falls outside the min/max/step ranges.")

string G_DIV = "Divergence Settings"
int pivot_left  = input.int(5, "Pivot Left Bars", minval=1, group=G_DIV)
int pivot_right = input.int(2, "Pivot Right Bars", minval=1, group=G_DIV)
int max_div_bars= input.int(60, "Max Divergence Bars", minval=10, group=G_DIV)

string G_TRD = "Trade Rules"
float sl_mult     = input.float(1.5, "Stop Loss ATR Multiplier", step=0.1, group=G_TRD)
float tp_mult     = input.float(2.0, "Take Profit ATR Multiplier", step=0.1, group=G_TRD)
bool opp_exit    = input.bool(true, "Exit on Opposite Signal", group=G_TRD)

string G_VIS = "Visuals"
int default_len = input.int(14, "Default Visual RSI Period", group=G_VIS, tooltip="Used before the Out-of-Sample period starts. Switches to the chosen OOS period during Out-of-Sample.")
bool show_exits = input.bool(true, "Show Trade Exits on Chart", group=G_VIS, tooltip="Plots the Stop Loss and Take Profit levels when a trade is active.")
bool show_bg = input.bool(true, "Show Period Backgrounds", group=G_VIS, tooltip="Creates a gradient background on the chart for the In-Sample and Out-of-Sample periods.")
color is_bg_col = input.color(color.new(#5b9cf6, 80), "IS Gradient", group=G_VIS, inline="bg")
color oos_bg_col = input.color(color.new(#f6b25b, 80), "OOS Gradient", group=G_VIS, inline="bg")

string G_DASH = "Dashboard"
string dash_pos_in = input.string("Bottom Right", "Dashboard Position", options=["Top Right", "Top Center", "Top Left", "Middle Right", "Middle Center", "Middle Left", "Bottom Right", "Bottom Center", "Bottom Left"], group=G_DASH)
string dash_size_in = input.string("Tiny", "Dashboard Size", options=["Micro", "Tiny", "Small", "Normal", "Large", "Huge"], group=G_DASH)
string extra_metric_1 = input.string("None", "Extra Dashboard Metric 1", options=["None", "Net Profit", "Win Rate", "Profit Factor", "Drawdown", "Return / Drawdown", "Average Trade", "Gross Profit", "Total Trades", "Sharpe Ratio", "Z-Score (Dependency)"], group=G_DASH)
string extra_metric_2 = input.string("None", "Extra Dashboard Metric 2", options=["None", "Net Profit", "Win Rate", "Profit Factor", "Drawdown", "Return / Drawdown", "Average Trade", "Gross Profit", "Total Trades", "Sharpe Ratio", "Z-Score (Dependency)"], group=G_DASH)

string parsed_pos = switch dash_pos_in
    "Top Right" => position.top_right
    "Top Center" => position.top_center
    "Top Left" => position.top_left
    "Middle Right" => position.middle_right
    "Middle Center" => position.middle_center
    "Middle Left" => position.middle_left
    "Bottom Right" => position.bottom_right
    "Bottom Center" => position.bottom_center
    "Bottom Left" => position.bottom_left
    => position.bottom_right

int parsed_size = switch dash_size_in
    "Micro" => 6
    "Tiny" => 8
    "Small" => 10
    "Normal" => 14
    "Large" => 20
    "Huge" => 36
    => 10


//---------------------------------------------------------------------------------------------------------------------}
// Types
//---------------------------------------------------------------------------------------------------------------------{
type Pivot
    int bar_index = na
    float price = na
    float rsi = na

type SimState
    int length
    float prev_up = na
    float prev_down = na
    float rsi = na
    
    array<float> rsi_hist
    array<float> low_hist
    array<float> high_hist
    array<int> bar_hist
    
    Pivot last_ph
    Pivot last_pl
    
    bool div_bull = false
    bool div_bear = false
    Pivot current_bull_start
    Pivot current_bear_start
    
    int pos = 0
    float entry_price = na
    float sl = na
    float tp = na
    int entry_period = 0 // 1 = IS, 2 = OOS, 3 = FWD
    
    float is_profit = 0.0
    float is_gross_profit = 0.0
    float is_gross_loss = 0.0
    int is_trades = 0
    int is_wins = 0
    float is_peak = 1.0
    float is_dd = 0.0
    float is_profit_sq = 0.0
    int is_runs = 0
    int last_is_trade_sign = 0
    
    float oos_profit = 0.0
    float oos_gross_profit = 0.0
    float oos_gross_loss = 0.0
    int oos_trades = 0
    int oos_wins = 0
    float oos_peak = 1.0
    float oos_dd = 0.0
    float oos_profit_sq = 0.0
    int oos_runs = 0
    int last_oos_trade_sign = 0
    
    float fwd_profit = 0.0
    float fwd_gross_profit = 0.0
    float fwd_gross_loss = 0.0
    int fwd_trades = 0
    int fwd_wins = 0
    float fwd_peak = 1.0
    float fwd_dd = 0.0
    float fwd_profit_sq = 0.0
    int fwd_runs = 0
    int last_fwd_trade_sign = 0
    
    array<float> is_equity
    array<float> oos_equity
    array<float> fwd_equity

//---------------------------------------------------------------------------------------------------------------------}
// Methods
//---------------------------------------------------------------------------------------------------------------------{
method check_pivots(SimState sim, int left, int right, int max_bars) =>
    sim.div_bull := false
    sim.div_bear := false
    
    if sim.rsi_hist.size() >= left + right + 1
        // Pivot Low
        float rsi_cand_low = sim.rsi_hist.get(right)
        bool is_pl = true
        for i = 0 to left + right
            if i != right and sim.rsi_hist.get(i) <= rsi_cand_low
                is_pl := false
                break
                
        if is_pl
            float price_cand_low = sim.low_hist.get(right)
            int p_bar = sim.bar_hist.get(right)
            
            if not na(sim.last_pl.price)
                if rsi_cand_low > sim.last_pl.rsi and price_cand_low < sim.last_pl.price and (p_bar - sim.last_pl.bar_index) <= max_bars
                    sim.div_bull := true
                    sim.current_bull_start := sim.last_pl
            
            sim.last_pl := Pivot.new(p_bar, price_cand_low, rsi_cand_low)

        // Pivot High
        float rsi_cand_high = sim.rsi_hist.get(right)
        bool is_ph = true
        for i = 0 to left + right
            if i != right and sim.rsi_hist.get(i) >= rsi_cand_high
                is_ph := false
                break
                
        if is_ph
            float price_cand_high = sim.high_hist.get(right)
            int p_bar = sim.bar_hist.get(right)
            
            if not na(sim.last_ph.price)
                if rsi_cand_high < sim.last_ph.rsi and price_cand_high > sim.last_ph.price and (p_bar - sim.last_ph.bar_index) <= max_bars
                    sim.div_bear := true
                    sim.current_bear_start := sim.last_ph
            
            sim.last_ph := Pivot.new(p_bar, price_cand_high, rsi_cand_high)

method record_trade(SimState sim, float profit) =>
    int trade_sign = profit > 0 ? 1 : -1
    if sim.entry_period == 1
        if sim.is_trades > 0 and sim.last_is_trade_sign != 0 and sim.last_is_trade_sign != trade_sign
            sim.is_runs += 1
        if sim.is_trades == 0
            sim.is_runs := 1
        sim.last_is_trade_sign := trade_sign
        sim.is_profit_sq += profit * profit
        
        sim.is_trades += 1
        if profit > 0
            sim.is_wins += 1
            sim.is_gross_profit += profit
        else
            sim.is_gross_loss += math.abs(profit)
            
        sim.is_profit += profit
        float current_eq = 1.0 + sim.is_profit
        if current_eq > sim.is_peak
            sim.is_peak := current_eq
        float dd = (sim.is_peak - current_eq) / math.max(sim.is_peak, 0.000001)
        if dd > sim.is_dd
            sim.is_dd := dd
        sim.is_equity.push(current_eq)
    else if sim.entry_period == 2
        if sim.oos_trades > 0 and sim.last_oos_trade_sign != 0 and sim.last_oos_trade_sign != trade_sign
            sim.oos_runs += 1
        if sim.oos_trades == 0
            sim.oos_runs := 1
        sim.last_oos_trade_sign := trade_sign
        sim.oos_profit_sq += profit * profit
        
        sim.oos_trades += 1
        if profit > 0
            sim.oos_wins += 1
            sim.oos_gross_profit += profit
        else
            sim.oos_gross_loss += math.abs(profit)
            
        sim.oos_profit += profit
        float current_eq = 1.0 + sim.oos_profit
        if current_eq > sim.oos_peak
            sim.oos_peak := current_eq
        float dd = (sim.oos_peak - current_eq) / math.max(sim.oos_peak, 0.000001)
        if dd > sim.oos_dd
            sim.oos_dd := dd
        sim.oos_equity.push(current_eq)
    else if sim.entry_period == 3
        if sim.fwd_trades > 0 and sim.last_fwd_trade_sign != 0 and sim.last_fwd_trade_sign != trade_sign
            sim.fwd_runs += 1
        if sim.fwd_trades == 0
            sim.fwd_runs := 1
        sim.last_fwd_trade_sign := trade_sign
        sim.fwd_profit_sq += profit * profit
        
        sim.fwd_trades += 1
        if profit > 0
            sim.fwd_wins += 1
            sim.fwd_gross_profit += profit
        else
            sim.fwd_gross_loss += math.abs(profit)
            
        sim.fwd_profit += profit
        float current_eq = 1.0 + sim.fwd_profit
        if current_eq > sim.fwd_peak
            sim.fwd_peak := current_eq
        float dd = (sim.fwd_peak - current_eq) / math.max(sim.fwd_peak, 0.000001)
        if dd > sim.fwd_dd
            sim.fwd_dd := dd
        sim.fwd_equity.push(current_eq)

method update_trades(SimState sim, float c_low, float c_high, float c_close, float atr_val, bool in_is, bool in_oos, bool in_fwd, bool exit_opp, float sl_m, float tp_m) =>
    bool exited = false
    if sim.pos == 1
        if c_low <= sim.sl
            float profit = (sim.sl - sim.entry_price) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
        else if c_high >= sim.tp
            float profit = (sim.tp - sim.entry_price) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
        else if exit_opp and sim.div_bear
            float profit = (c_close - sim.entry_price) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
            
    else if sim.pos == -1
        if c_high >= sim.sl
            float profit = (sim.entry_price - sim.sl) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
        else if c_low <= sim.tp
            float profit = (sim.entry_price - sim.tp) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
        else if exit_opp and sim.div_bull
            float profit = (sim.entry_price - c_close) / sim.entry_price
            sim.record_trade(profit)
            sim.pos := 0
            exited := true
            
    if sim.pos == 0 and not exited
        if in_is or in_oos or in_fwd
            if sim.div_bull and not na(atr_val)
                sim.pos := 1
                sim.entry_price := c_close
                sim.sl := c_close - atr_val * sl_m
                sim.tp := c_close + atr_val * tp_m
                sim.entry_period := in_is ? 1 : (in_oos ? 2 : 3)
            else if sim.div_bear and not na(atr_val)
                sim.pos := -1
                sim.entry_price := c_close
                sim.sl := c_close + atr_val * sl_m
                sim.tp := c_close - atr_val * tp_m
                sim.entry_period := in_is ? 1 : (in_oos ? 2 : 3)

get_high_low(int start_b, int end_b) =>
    float max_p = -999999.0
    float min_p = 999999.0
    int len = math.max(0, bar_index - start_b)
    for i = math.max(0, bar_index - end_b) to len
        if high[i] > max_p
            max_p := high[i]
        if low[i] < min_p
            min_p := low[i]
    [max_p, min_p]

method to_sparkline(array<float> arr) =>
    if arr.size() <= 1
        "N/A"
    else
        float min_v = arr.min()
        float max_v = arr.max()
        float range_v = max_v - min_v
        array<string> chars = array.from(" ", "▂", "▃", "▄", "▅", "▆", "▇", "█")
        string res = ""
        float step = math.max(1, arr.size() / 15.0)
        for i = 0 to 14
            int idx = math.round(i * step)
            if idx >= arr.size()
                idx := arr.size() - 1
            float val = arr.get(idx)
            int char_idx = range_v == 0 ? 0 : math.round(((val - min_v) / range_v) * 7)
            res += chars.get(math.max(0, math.min(7, char_idx)))
        res

method cell(table tb, int col, int row, string txt, color txt_color=#DBDBDB, string align=text.align_center) =>
    table.cell(tb, col, row, txt, text_color=txt_color, text_size=parsed_size, text_halign=align, bgcolor=na)

method divider(table tb, int row, int last_col) =>    
    string rowDivider = '━━━━━━━━━━━━━━━━━━━━━━━━━━'
    table.merge_cells(tb, 0, row, last_col, row)
    table.cell(tb, 0, row, rowDivider, text_color=BORDERS, text_size=parsed_size, text_halign=text.align_center, height=1)

method get_metric_val(SimState sim, string metric, int period) =>
    float profit = period == 1 ? sim.is_profit : period == 2 ? sim.oos_profit : sim.fwd_profit
    float profit_sq = period == 1 ? sim.is_profit_sq : period == 2 ? sim.oos_profit_sq : sim.fwd_profit_sq
    int trades = period == 1 ? sim.is_trades : period == 2 ? sim.oos_trades : sim.fwd_trades
    int wins = period == 1 ? sim.is_wins : period == 2 ? sim.oos_wins : sim.fwd_wins
    float gross_profit = period == 1 ? sim.is_gross_profit : period == 2 ? sim.oos_gross_profit : sim.fwd_gross_profit
    float gross_loss = period == 1 ? sim.is_gross_loss : period == 2 ? sim.oos_gross_loss : sim.fwd_gross_loss
    float dd = period == 1 ? sim.is_dd : period == 2 ? sim.oos_dd : sim.fwd_dd
    int runs = period == 1 ? sim.is_runs : period == 2 ? sim.oos_runs : sim.fwd_runs

    float val = 0.0
    if metric == "Net Profit"
        val := trades > 0 ? profit : -999.0
    else if metric == "Win Rate"
        val := trades > 0 ? (wins * 100.0) / trades : -999.0
    else if metric == "Profit Factor"
        val := trades == 0 ? -999.0 : (gross_loss == 0 ? (gross_profit > 0 ? 999.0 : 0.0) : gross_profit / gross_loss)
    else if metric == "Drawdown"
        val := trades > 0 ? dd : -999.0
    else if metric == "Return / Drawdown"
        val := trades > 0 ? (dd > 0 ? profit / dd : (profit > 0 ? 999.0 : 0.0)) : -999.0
    else if metric == "Average Trade"
        val := trades > 0 ? profit / trades : -999.0
    else if metric == "Gross Profit"
        val := trades > 0 ? gross_profit : -999.0
    else if metric == "Total Trades"
        val := trades > 0 ? trades : -999.0
    else if metric == "Sharpe Ratio"
        float var_p = trades > 0 ? (profit_sq - (profit * profit) / trades) / trades : 0.0
        float sd_p = math.sqrt(math.max(0.0, var_p))
        val := trades > 0 ? (sd_p == 0 ? 0.0 : (profit / trades) / sd_p) : -999.0
    else if metric == "Z-Score (Dependency)"
        float W = wins
        float L = trades - wins
        float N = trades
        float R = runs
        if N > 1
            float E = 1.0 + (2.0 * W * L) / N
            float var_runs = (2.0 * W * L * (2.0 * W * L - N)) / (N * N * (N - 1.0))
            float sd_runs = math.sqrt(math.max(0.0, var_runs))
            val := sd_runs == 0 ? 0.0 : (R - E) / sd_runs
        else
            val := -999.0
    val

method format_metric_str(SimState sim, string metric, int period) =>
    float val = sim.get_metric_val(metric, period)
    if val == -999.0
        "Not Enough Data"
    else if metric == "Net Profit" or metric == "Average Trade" or metric == "Gross Profit" or metric == "Drawdown"
        str.tostring(val * 100, format.mintick) + "%"
    else if metric == "Win Rate"
        str.tostring(val, "#.##") + "%"
    else if metric == "Total Trades"
        str.tostring(val, "#")
    else
        str.tostring(val, "#.##")

method get_metric_col(SimState sim, string metric, int period) =>
    float val = sim.get_metric_val(metric, period)
    if val == -999.0
        DATA
    else if metric == "Net Profit" or metric == "Return / Drawdown" or metric == "Average Trade" or metric == "Gross Profit" or metric == "Sharpe Ratio" or metric == "Z-Score (Dependency)"
        val > 0 ? color.new(#089981, 0) : val < 0 ? color.new(#f23645, 0) : DATA
    else if metric == "Drawdown"
        val > 0 ? color.new(#f23645, 0) : DATA
    else
        DATA

//---------------------------------------------------------------------------------------------------------------------}
// Core Logic
//---------------------------------------------------------------------------------------------------------------------{
var array<SimState> sim_states = array.new<SimState>()
if barstate.isfirst
    for len = min_len to max_len by step_len
        sim_states.push(SimState.new(
             length = len,
             rsi_hist = array.new<float>(),
             low_hist = array.new<float>(),
             high_hist = array.new<float>(),
             bar_hist = array.new<int>(),
             last_ph = Pivot.new(),
             last_pl = Pivot.new(),
             current_bull_start = Pivot.new(),
             current_bear_start = Pivot.new(),
             is_equity = array.new<float>(1, 1.0),
             oos_equity = array.new<float>(1, 1.0),
             fwd_equity = array.new<float>(1, 1.0)
             ))

float change_val = close - nz(close[1], close)
float up_val = math.max(0, change_val)
float down_val = math.max(0, -change_val)

bool in_is = time >= is_start and time <= is_end
bool in_oos = time >= oos_start and time <= oos_end
bool in_fwd = time > oos_end
float atr_val = ta.atr(14)

for sim in sim_states
    float alpha = 1.0 / sim.length
    sim.prev_up := na(sim.prev_up) ? up_val : alpha * up_val + (1 - alpha) * sim.prev_up
    sim.prev_down := na(sim.prev_down) ? down_val : alpha * down_val + (1 - alpha) * sim.prev_down
    
    if sim.prev_down == 0
        if sim.prev_up == 0
            sim.rsi := nz(sim.rsi, 50)
        else
            sim.rsi := 100
    else
        float rs = sim.prev_up / sim.prev_down
        sim.rsi := 100 - (100 / (1 + rs))
    
    sim.rsi_hist.unshift(sim.rsi)
    sim.low_hist.unshift(low)
    sim.high_hist.unshift(hig
// ... [truncated at 20000 chars; full source via library_get_source_code]
```
