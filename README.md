# DuckCSV

High-performance CSV/TSV/Parquet viewer powered by DuckDB. Edit, query, filter, and profile your data directly in VS Code.

<!-- IMMAGINE 1: Hero screenshot — la tabella aperta con dati, header colorati, row numbers visibili. Mostra il look & feel generale. -->
![DuckCSV Preview](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/hero.png)

## Features

### View & Navigate
- **Instant rendering** — Open files with millions of rows. Virtual scrolling keeps it smooth.
- **Parquet support** — Open `.parquet` files alongside CSV/TSV.
- **Auto-delimiter detection** — Comma, semicolon, tab, pipe — detected automatically.
- **Sticky headers** — Column headers stay visible as you scroll.
- **Column types** — DuckDB infers types (INTEGER, VARCHAR, DATE, etc.) and displays them in the header.

### Edit
- **Cell editing** — Double-click any cell to edit. Type changes are handled automatically.
- **Row operations** — Insert rows above/below, delete single or multiple rows via right-click.
- **Undo/Redo** — Full undo history with Cmd+Z / Cmd+Shift+Z (Ctrl+Z / Ctrl+Shift+Z on Windows and Linux).
- **Save** — Cmd+S (Ctrl+S) writes back to the original file. Save As for a new file.

### Sort, Filter & Search
- **Column sort** — Click header arrows for ascending/descending sort.
- **Column filters** — Funnel icon opens a dropdown with unique values. Multi-select to filter.
- **Global search** — Search across all columns with highlighting. Debounced for performance.

### SQL Queries
- **DuckDB SQL** — Write queries in the built-in query bar. Full DuckDB SQL support.
- **Inline or side panel** — Run queries inline (replaces current view) or in a separate panel.
- **Autocomplete** — Column names and table names autocomplete as you type.
- **Query history** — Access previous queries from the history dropdown.

<!-- IMMAGINE 5: Query bar con una SELECT scritta, autocomplete visibile, risultato inline. -->
![SQL Query](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/sql-query.png)

### Multi-Table Workspace
- **Load multiple files** — Open the workspace and load multiple CSV/TSV/Parquet files.
- **JOIN across files** — Run SQL JOINs between tables like a local database.
- **Table switching** — Switch between loaded tables with the dropdown.

<!-- IMMAGINE 6: Workspace con 2-3 tabelle caricate nella tables bar, query JOIN visibile. -->
![Workspace](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/workspace.png)

### Data Profiling
- **Column stats** — Click the 📊 button on any column header to see: total rows, non-null count, unique values, null %, min, max, mean, median, std dev.
- **Selection stats** — Select cells in a single column to see count, sum, avg, min, max in the status bar. Calculated via SQL on the full dataset.

### Copy & Export
- **Excel-like selection** — Click cells, drag rows/columns, Shift+click for ranges.
- **Copy with headers** — Cmd+C (Ctrl+C) copies selection with headers and file delimiter.
- **Export** — Export query results or filtered data to CSV/TSV/Parquet.

## Getting Started

1. Open any `.csv`, `.tsv`, or `.parquet` file
2. Click the table icon in the top-right corner of the editor
3. That's it — you're in

**Commands:**
- `DuckCSV: Open Preview` — open the current file as an interactive table
- `DuckCSV: Open Workspace` — load multiple files and query across them

**Keyboard shortcuts:**

| Action | macOS | Windows / Linux |
|---|---|---|
| Open preview for the current file | `Cmd+K V` | `Ctrl+K V` |
| Save changes | `Cmd+S` | `Ctrl+S` |
| Save As (choose format) | `Cmd+Shift+S` | `Ctrl+Shift+S` |
| Undo / Redo | `Cmd+Z` / `Cmd+Shift+Z` | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Copy selection (with headers) | `Cmd+C` | `Ctrl+C` |
| Run query inline | `Cmd+Enter` | `Ctrl+Enter` |
| Run query in side panel | `Cmd+Shift+Enter` | `Ctrl+Shift+Enter` |
| New line in the query bar | `Enter` | `Enter` |
| Navigate between cells | Arrow keys / `Tab` | Arrow keys / `Tab` |
| Edit a cell | Double-click | Double-click |

The keyboard shortcuts button in the toolbar shows the keys for your platform.

**Querying:** in SQL the file is a table named after it (lower case, other
characters replaced by `_`, e.g. `Sales 2024.csv` → `sales_2024`); the name is
shown above the query bar.

## Requirements

- VS Code 1.106.0+
- No external tools needed — DuckDB is bundled: native DuckDB on Windows, macOS
  and Linux (x64 and arm64), DuckDB-WASM on other platforms

## Settings

- `duckcsv.engine` — `auto` (default): native DuckDB, which uses every core but
  one, has no memory cap and spills to disk; DuckDB-WASM where it isn't
  available. `wasm`: always DuckDB-WASM (one core, at most 4 GB of memory).
  Takes effect after reloading the window.

## License

Apache 2.0 — see [LICENSE](LICENSE)

## Acknowledgments

Thanks to Christophe Ricco for the support and feedback during development.
