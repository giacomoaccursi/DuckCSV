/**
 * ViewState — encapsulates view state (sort, filters, search).
 * Reusable by both single-file and workspace panels.
 */

import { SortState, SortDirection, ColumnFilters } from '../types';

export class ViewState {
  sort: SortState = { columnIndex: -1, direction: 'none' };
  filters: ColumnFilters = {};
  searchTerm: string = '';

  /**
   * The table's view while an inline query's result is shown. Kept by column
   * position, a result's sort and filters applied to the table's column at
   * the same place once the query went (and the table's own were lost).
   */
  private tableView: { sort: SortState; filters: ColumnFilters; searchTerm: string } | null = null;

  reset(): void {
    this.clear();
    this.tableView = null;
  }

  /** A query's result is shown: its own view; the table's is kept (the first time) for when it goes. */
  enterQuery(): void {
    if (!this.tableView) { this.tableView = { sort: this.sort, filters: this.filters, searchTerm: this.searchTerm }; }
    this.clear();
  }

  /** The query's result is gone: the table's view is back. */
  leaveQuery(): void {
    if (this.tableView) {
      ({ sort: this.sort, filters: this.filters, searchTerm: this.searchTerm } = this.tableView);
      this.tableView = null;
    } else {
      this.clear();
    }
  }

  private clear(): void {
    this.sort = { columnIndex: -1, direction: 'none' };
    this.filters = {};
    this.searchTerm = '';
  }

  applySort(columnIndex: number, direction: SortDirection): void {
    this.sort = { columnIndex, direction };
  }

  applySearch(term: string): void {
    this.searchTerm = term;
  }

  applyFilters(filters: ColumnFilters): void {
    this.filters = filters;
  }
}
