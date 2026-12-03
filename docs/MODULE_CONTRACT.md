# OPTIMUS frontend module contract

Every feature module lives at `assets/js/modules/<name>.js` and exports the
same shape. `main.js` imports them statically, registers their routes and
builds the navigation from them.

## Required exports

```js
export const route    = 'inventory';        // hash path, no leading `#`
export const title    = 'Inventori Pintar'; // nav label and document title
export const iconName = 'inventory';        // key of the icon set (ui/icons.js)
export function render(ctx) { /* returns a DOM Node */ }
```

`ctx` is `{ path, params, query }` where `params`/`query` come from the URL.

## Optional exports

```js
export function onMount(ctx) {}  // after the node is in the document
export function onShow(ctx) {}   // every time the route becomes visible again
export function cleanup() {}     // before the next route replaces this view
```

Anything subscribed to the event bus **must** be unsubscribed in `cleanup`.

## Rules

1. **No invented numbers.** Every amount shown to the user comes from the
   Rust engine (`core/engine.js`) or from stored records
   (`core/session.js`). The browser never computes a cost, a coverage
   percentage or a waste figure on its own — except trivial sums of stored
   records, which are labelled as such.
2. **No invented dates.** Never generate an expiry date. Only render the
   `expires_on` the user typed, or the explicitly labelled `usable_days`
   estimate (shown as an estimate).
3. **Status honesty.** Use `statusLabel()`/`verdict()` from
   `ui/components.js`. Only the engine may say `Optimal`; heuristic results
   render as `Layak`.
4. **Indonesian UI text, English code comments.**
5. **Palette discipline**: light theme, clean neutral base with a restrained
   deep-green accent, no decorative imagery. Use the CSS classes already in
   `assets/css/app.css` — do not add new stylesheets.
6. **Accessible**: every input has a label, every icon-only button has
   `aria-label`, tables have headers, focus must be visible, and the whole
   view must be operable from the keyboard.
7. **Responsive**: layouts must work at 360px and at 1440px. Use the
   existing `.grid--2 / --3 / --4 / --sidebar / --split` helpers.
8. **Empty, loading and error states are mandatory.** Never render a blank
   region.

## Available modules

### DOM
`ui/dom.js` — `h(selector, props, ...children)`, `s(tag, attrs, ...)`,
`clear(node)`, `mount(node, ...)`, `$(sel)`, `$$(sel)`, `focusables(root)`.

`h` props support `class`, `style`, `dataset`, `on: {event: fn}`, `html`,
`ref`, plus normal attributes/properties.

### Icons
`ui/icons.js` — `icon(name, { size, title, cls })`. Names include:
`dashboard profile inventory planner budget waste scenarios history reports
settings plus minus close check edit trash copy download upload refresh play
arrowRight arrowLeft arrowUp arrowDown chevronDown chevronRight info warning
error success search filter calendar cart clock menu dots spark layers book eye
link flask save undo`.

### Components
`ui/components.js`:

| Function | Purpose |
| --- | --- |
| `pageHead({eyebrow,title,sub,actions})` | standard page header |
| `card({title,hint,actions,body,foot,flush,sunk,cls})` | card container |
| `stat(label, value, {delta,small,title})` | metric cell |
| `kpi(...cells)` | metric grid |
| `statusLabel(status)`, `badge(text,tone)`, `statusBadge(envelope)` | status pills |
| `verdict(envelope)` | large result banner |
| `meter({name,value,max,display,tone})` | progress meter |
| `alert({tone,title,body,actions})` | inline message (`info ok warn err`) |
| `emptyState({iconName,title,text,action})` | empty state |
| `field({label,hint,input,error,required})` | labelled form field |
| `textInput({...})`, `numberInput({...})`, `select({...})`, `checkbox({...})` | inputs |
| `segmented({items,value,onChange,label})` | small exclusive toggle |
| `tabs({items,value,onChange,label})` → `{root,select}` | tab strip |
| `table({columns,rows,empty,compact,rowKey,onRowClick,caption})` | data table |
| `notesList(notes)` | renders the engine explanation notes |
| `algorithmPanel(algorithm,{stats})` | algorithm + guarantees disclosure |
| `rp(value)`, `units(value,unit)`, `expiryChip(days,expiresOn)` | inline values |
| `kv(pairs)`, `section(title,...children)` | report layout |
| `skeleton(lines)`, `prose(text,{clamp})` | placeholders |

### Charts
`ui/charts.js` — all return an accessible `<figure>` with a hidden data table:
`hbarChart({items,caption,format,max})`,
`barChart({points,caption,format,showValues,height})`,
`lineChart({series,labels,caption,format,height})`,
`stackedBar({segments,caption,format})`,
`donutChart({items,caption,format,centerValue,centerLabel})`,
`gauge({ratio,caption,centerValue,centerLabel,tone})`,
`compareBars({pairs,caption})`.

### Overlays
`ui/overlay.js` — `toast({tone,title,text,timeout})`, `notify.ok/err/warn/info`,
`dismissToast(id)`, `announce(text)`,
`modal({title,body,actions,wide,onClose,dismissible})` → `{close,root}`,
`confirmDialog({title,message,confirmLabel,cancelLabel,danger})` → `Promise<boolean>`,
`promptDialog({title,label,value,placeholder,hint,validate})` → `Promise<string|null>`.

### Formatting
`core/format.js` — `rupiah(v)`, `rupiahPlain(v)`, `rupiahShort(v)`,
`num(v,maxFrac)`, `num2(v)`, `pct(v,alreadyPercent,digits)`, `ms(v)`,
`bytes(v)`, `dateTime(v)`, `dateOnly(v)`, `ago(v)`, `count(n,noun)`,
`clamp(text,max)`, `parseISODate(s)`, `toISODate(d)`, `todayISO()`,
`dayDelta(from,to)`, `shiftISO(base,days)`.

### Session
`core/session.js` — `session` object plus:

- Profiles: `getProfile()`, `createProfile(patch,{seedSample})`,
  `selectProfile(id)`, `updateProfile(patch)`, `deleteProfile(id)`.
- Inventory: `addInventory(row)`, `updateInventory(id,patch)`,
  `removeInventory(id)`, `removeInventoryMany(ids)`.
- Prices: `setPrice(ingredientId, unitPriceIdr|null)`,
  `effectivePrices({includeSample})`.
- Meals: `saveMeal(meal)`, `removeMeal(id)`, `effectiveMeals({includeSample})`.
- Menu: `setMenu(entries)`, `clearMenu()`, `session.menu`.
- Engine: `buildInput(opts)`, `buildGeneratedInput(opts)`.
- Records: `recordRun(run)`, `removeRun(id)`,
  `recordActual('waste'|'purchases', row)`, `removeActual(kind, id)`.
- Scenarios: `saveScenario(scenario)`, `removeScenario(id)`.
- Settings: `getFlag(key)`, `setFlag(key,value)`, `SETTINGS`.
- Data: `exportData()`, `importData(doc)`, `resetAll()`, `storageStats()`.
- Collections on `session`: `profiles profile inventory prices meals menu
  runs waste purchases scenarios storageOk storageError useSampleMeals`.

`session.inventory` rows look like:

```js
{ id, profileId, ingredient_id, name, category, quantity, unit,
  unit_price_idr, purchased_on, expires_on, usable_days, min_stock,
  source: 'user'|'sample', created_at, updated_at }
```

`session.menu` rows: `{ id, profileId, day, meal_id, servings, order }`.

`session.waste` rows (actual, user-recorded):
`{ id, profileId, ingredient_id, name, qty, unit, value_idr, reason,
   recorded_on, created_at, updated_at }`.

`session.purchases` rows (actual):
`{ id, profileId, ingredient_id, name, qty, unit, amount_idr, note,
   recorded_on, created_at, updated_at }`.

`session.scenarios` rows:
`{ id, profileId, name, patch, result, created_at, updated_at }` where
`patch` is a partial profile (`{budget_idr, exclusions, period_days, ...}`).

### Engine
`core/engine.js` — `runOptimize(opts)`, `runAnalyze(opts)`,
`optimizeSolution(opts)`, `runScenario(profilePatch, opts)`,
`summarize(envelope)`, `lastRun()`, `isSuccess(envelope)`,
`errorEnvelope(solver, err)`.

`summarize(envelope)` returns
`{ hasSolution, budget, coverage, metrics, purchases, rejected, wasteRisk,
   remaining, requirements, menu, notes, lpLowerBound, integralityGap,
   planGenerated, context }`.

Engine envelope shape (from Rust `SolveEnvelope`):

```js
{ schema, solver, status: 'optimal'|'feasible'|'infeasible'|'unbounded'|'invalid'|'error',
  feasible, optimal, objective, sense, message, explanation,
  algorithm: { id, name, description, complexity, guarantees },
  stats: { time_ms, iterations, explored, input_size, steps_recorded, steps_total },
  steps: [{ index, phase, title, detail, data }],
  violations: [{ code, field, message, severity }],
  conflicts: [{ code, severity, message, involved, suggestion }],
  solution }
```

`household_optimize` solution:

```js
{ context: { today, period_days, end_date, risk_days },
  menu: [{ day, meal_id, meal_name, servings, source: 'auto'|'manual', uses: [id] }],
  requirements: [{ ingredient_id, name, unit, required, from_stock, deficit, covered_pct, dependents }],
  allocations: [{ ingredient_id, lot_index, qty, day, expires_on, reason }],
  purchases: [{ ingredient_id, name, unit, qty, unit_price_idr, cost_idr,
 penalty_idr, priority, reason }],
  rejected: [{ ingredient_id, name, unit, unfunded_qty, cost_idr, priority, reason }],
  waste_risk: [{ ingredient_id, name, lot_index, qty, unit, value_idr,
                 expires_on, kind: 'expired_unused'|'expiring_soon', reason }],
  remaining: [{ ingredient_id, name, lot_index, qty, unit, value_idr,
                expires_on, days_to_expiry }],
  budget: { budget_idr, planned_cost_idr, utilization, headroom_idr,
            full_coverage_cost_idr, shortfall_idr, budget_shadow_price, binding },
  coverage: { required_units, covered_units, covered_pct,
              servings_covered, servings_total, unfunded_count },
  metrics: { inventory_value_idr, expired_value_idr, at_risk_value_idr,
             low_stock_count, expiring_count, undated_count },
  notes: [{ code, title, detail, kind: 'why'|'constraint'|'rejected'|'tradeoff'|'info',
            severity, refs }],
  lp_lower_bound, integrality_gap, plan_generated }
```

`household_analyze` solution:

```js
{ context, metrics,
  low_stock: [{ ingredient_id, name, qty, unit, min_stock, deficit }],
  expiring: [{ ingredient_id, name, lot_index, qty, unit, value_idr,
               expires_on, days_to_expiry, basis: 'dated'|'estimated'|'undated' }],
  lots: [{ ingredient_id, name, lot_index, qty, unit, value_idr,
           days_to_expiry, basis }],
  by_category: [{ category, value_idr, lots }] }
```

### Other
- `core/events.js` — `bus.on(event, handler)` → unsubscribe function,
  `bus.emit(event, payload)`. Events: `engine:ready engine:error
  session:ready session:changed profile:changed profile:deleted
  inventory:changed prices:changed meals:changed menu:changed run:completed
  runs:changed scenario:changed actual:changed settings:changed
  data:imported toast nav:changed`.
- `core/router.js` — `navigate(path,{replace})`, `refresh()`, `href(path,query)`,
  `currentRoute()`.
- `core/storage.js` — raw IndexedDB access (`put getAll del ...`), used only
  by `session.js`.
- `onboarding.js` — tur animasi 7 langkah: `openOnboarding({restart,from})`,
  `hasSeenOnboarding()`, `closeOnboarding()`, `STEPS`, `STEP_COUNT`.

## Testing your module

```bash
node --input-type=module -e "await import('./assets/js/modules/<name>.js')"
```

must print nothing (module evaluation succeeds). Then serve the app and load
`#/<route>` in a browser; the view must render without console errors.
