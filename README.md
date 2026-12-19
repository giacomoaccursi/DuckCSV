# DuckCSV

Open, edit and query your data files right in VS Code: CSV, TSV, Parquet and
JSON, plus Excel workbooks and SQLite or DuckDB databases. Files with millions
of rows are no problem: DuckCSV is built on DuckDB.

<!-- IMMAGINE 1: Hero screenshot — la tabella aperta con dati, header colorati, row numbers visibili. Mostra il look & feel generale. -->
![DuckCSV Preview](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/hero.png)

## Features

### Built for big files
- Open files with millions of rows and scroll through them smoothly
- Sort, filter, search and query the whole file, not just what's on screen

### Open almost anything
- CSV, TSV, Parquet and JSON files
- Excel workbooks and SQLite or DuckDB databases, to browse and query

### Edit like a spreadsheet
- Edit cells, paste from Excel, add or remove rows and columns
- Undo and redo anything
- Saving keeps your file as it was: only the cells you changed are different

### Review before saving
- The **Changes** button shows exactly what Save will change, side by side
- Put back any single change, or discard them all

### Work with JSON
- Browse a file as a tree or as nested tables, or turn any list into a table
- Edit values and keys in place

### Query with SQL
- DuckDB SQL with autocomplete and history
- See results in place or in a side panel

<!-- IMMAGINE 5: Query bar con una SELECT scritta, autocomplete visibile, risultato inline. -->
![SQL Query](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/sql-query.png)

### Multi-Table Workspace
- **Load multiple files** — Open the workspace and load CSV, TSV, Parquet, JSON and Excel files, or SQLite and DuckDB databases.
- **JOIN across files** — Run SQL JOINs between tables like a local database.
- **Table switching** — Switch between loaded tables with the dropdown.

<!-- IMMAGINE 6: Workspace con 2-3 tabelle caricate nella tables bar, query JOIN visibile. -->
![Workspace](https://raw.githubusercontent.com/giacomoaccursi/DuckCSV/main/media/screenshots/workspace.png)

### Sort, Filter & Search
- Sort by any column, filter by its values, search across all columns

### Data Profiling
- **Column stats** — Click the 📊 button on any column header to see: total rows, non-null count, unique values, null %, min, max, mean, median, std dev.
- **Selection stats** — Select cells in a single column to see count, sum, avg, min, max in the status bar. Calculated via SQL on the full dataset.

### Copy & Export
- **Excel-like selection** — Click cells, drag rows/columns, Shift+click for ranges.
- **Copy with headers** — Cmd+C (Ctrl+C) copies selection with headers and file delimiter.
- **Export** — Export query results or filtered data to CSV/TSV/Parquet.

<!-- IMMAGINE (da fare): la vista Changes, oppure un file JSON nella vista Tree. -->

## Getting started

1. Open a CSV, TSV or JSON file and click the table icon at the top right of
   the editor (or press `Cmd+K V` / `Ctrl+K V`).
2. Parquet and Excel files, and databases, open in DuckCSV directly.

To work with several files at once, run **DuckCSV: Open Workspace**.

| Action | macOS | Windows / Linux |
|---|---|---|
| Open in DuckCSV | `Cmd+K V` | `Ctrl+K V` |
| Save | `Cmd+S` | `Ctrl+S` |
| Undo / Redo | `Cmd+Z` / `Cmd+Shift+Z` | `Ctrl+Z` / `Ctrl+Y` |
| Run a query | `Cmd+Enter` | `Ctrl+Enter` |

The keyboard button in the toolbar lists every shortcut.

## Requirements

VS Code 1.106 or later. Nothing else to install: DuckDB is included.

## Settings

- `duckcsv.engine`: `auto` (default) uses the fastest DuckDB available on your
  machine; `wasm` always uses the WebAssembly version. Reload the window after
  changing it.

## License

Apache 2.0 — see [LICENSE](LICENSE)

## Acknowledgments

Thanks to Christophe Ricco for the support and feedback during development.
