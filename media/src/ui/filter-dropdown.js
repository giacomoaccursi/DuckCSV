/**
 * Column filter dropdown: shows unique values with checkboxes.
 * Search queries the backend with debounce for large datasets.
 *
 * The column's values and a search's matches are separate lists, each loaded
 * a page at a time as it is scrolled: the matches of a search are not the
 * column's values (clearing the search shows those again, still loadable),
 * and the answer to a search no longer shown is ignored.
 */

import { state } from '../core/state.js';
import { sendMessage } from '../core/messaging.js';

const SEARCH_DEBOUNCE_MS = 300;
/** Values per answer (see TableManager.getUniqueValues): fewer means there are no more. */
const VALUES_PAGE = 100;

let activeDropdown = null;
let activeColumnIndex = -1;
let selectionSet = new Set();
/** The lists loaded, by search term ('' = the column's values): only that and the search shown are kept. */
let lists = new Map();
/** The search whose matches are shown ('' = none). */
let shownTerm = '';

const newList = () => ({ values: [], hasMore: true, loading: true });

export function openFilterDropdown(columnIndex, anchorEl) {
  closeFilterDropdown();

  activeColumnIndex = columnIndex;
  selectionSet = new Set(state.filters[columnIndex] || []);
  lists = new Map([['', newList()]]);
  shownTerm = '';

  sendMessage({ type: 'getColumnValues', columnIndex });

  const dropdown = document.createElement('div');
  dropdown.className = 'filter-dropdown';
  dropdown.dataset.columnIndex = columnIndex;

  const rect = anchorEl.closest('th').getBoundingClientRect();
  dropdown.style.left = rect.left + 'px';
  dropdown.style.top = rect.bottom + 'px';
  dropdown.innerHTML = '<div class="filter-dropdown-loading">Loading values...</div>';

  document.body.appendChild(dropdown);
  activeDropdown = dropdown;

  setTimeout(() => {
    document.addEventListener('mousedown', handleOutsideClick);
  }, 0);
}

export function onColumnValuesReceived(data) {
  if (!activeDropdown) { return; }
  if (activeColumnIndex !== data.columnIndex) { return; }

  const term = data.term ?? '';
  const loaded = lists.get(term);
  if (!loaded) { return; } // a search no longer shown
  loaded.loading = false;
  loaded.hasMore = data.values.length >= VALUES_PAGE;
  loaded.values = data.isAppend ? loaded.values.concat(data.values) : data.values;

  const list = activeDropdown.querySelector('.filter-values-list');
  // First load: render the full content
  if (!list) { renderContent(data.columnIndex); return; }
  if (term !== shownTerm) { return; }
  if (data.isAppend) { appendToList(list, data.values); } else { updateList(list, loaded.values); }
}

export function closeFilterDropdown() {
  if (activeDropdown) {
    activeDropdown.remove();
    activeDropdown = null;
  }
  activeColumnIndex = -1;
  lists = new Map();
  shownTerm = '';
  document.removeEventListener('mousedown', handleOutsideClick);
}

function handleOutsideClick(e) {
  if (activeDropdown && !activeDropdown.contains(e.target) && !e.target.closest('.filter-btn')) {
    closeFilterDropdown();
  }
}

function updateList(list, values) {
  list.innerHTML = '';
  if (values.length === 0) {
    list.innerHTML = '<div class="filter-no-results">No matching values</div>';
    return;
  }
  values.forEach(value => {
    const item = createValueItem(value);
    list.appendChild(item);
  });
}

function appendToList(list, values) {
  values.forEach(value => {
    const item = createValueItem(value);
    list.appendChild(item);
  });
}

function createValueItem(value) {
  const item = document.createElement('label');
  item.className = 'filter-value-item';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.value = value;
  checkbox.checked = selectionSet.has(value);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) { selectionSet.add(value); }
    else { selectionSet.delete(value); }
  });

  const text = document.createElement('span');
  text.className = 'filter-value-text';
  text.textContent = value;
  text.title = value;

  item.appendChild(checkbox);
  item.appendChild(text);
  return item;
}

function renderContent(columnIndex) {
  if (!activeDropdown) { return; }

  activeDropdown.innerHTML = '';

  // Search input
  const searchBox = document.createElement('input');
  searchBox.type = 'text';
  searchBox.className = 'filter-search';
  searchBox.placeholder = 'Search values...';
  activeDropdown.appendChild(searchBox);

  // Buttons
  const btnRow = document.createElement('div');
  btnRow.className = 'filter-btn-row';

  const selectAllBtn = document.createElement('button');
  selectAllBtn.className = 'btn btn-sm';
  selectAllBtn.textContent = 'Select All';

  const clearBtn = document.createElement('button');
  clearBtn.className = 'btn btn-sm';
  clearBtn.textContent = 'Clear';

  btnRow.appendChild(selectAllBtn);
  btnRow.appendChild(clearBtn);
  activeDropdown.appendChild(btnRow);

  // Values list
  const list = document.createElement('div');
  list.className = 'filter-values-list';
  activeDropdown.appendChild(list);

  // Apply button
  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn btn-primary btn-sm filter-apply-btn';
  applyBtn.textContent = 'Apply';
  activeDropdown.appendChild(applyBtn);

  updateList(list, lists.get(shownTerm)?.values ?? []);

  // Lazy load on scroll (cursor-based: after the last value of the list shown)
  list.addEventListener('scroll', () => {
    const shown = lists.get(shownTerm);
    if (!shown || shown.loading || !shown.hasMore) { return; }
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 20) {
      const afterValue = shown.values[shown.values.length - 1];
      if (afterValue === undefined) { return; }
      shown.loading = true;
      sendMessage(shownTerm
        ? { type: 'searchColumnValues', columnIndex, term: shownTerm, afterValue }
        : { type: 'getColumnValues', columnIndex, afterValue });
    }
  });

  // Search with backend debounce
  let searchTimeout = null;
  searchBox.addEventListener('input', () => {
    const term = searchBox.value.trim();
    if (searchTimeout) { clearTimeout(searchTimeout); }

    if (!term) {
      // Empty search: the column's values again
      showList('');
      return;
    }

    searchTimeout = setTimeout(() => {
      // Query backend for matching values
      showList(term);
      sendMessage({ type: 'searchColumnValues', columnIndex, term });
    }, SEARCH_DEBOUNCE_MS);
  });

  /** Show the list of `term`: the column's values as loaded, or a new search (its matches replace the list when they come). */
  function showList(term) {
    for (const key of [...lists.keys()]) {
      if (key !== '') { lists.delete(key); }
    }
    if (term) { lists.set(term, newList()); }
    shownTerm = term;
    if (!term) { updateList(list, lists.get('')?.values ?? []); }
  }

  // Select All / Clear operate on currently visible values
  selectAllBtn.addEventListener('click', () => {
    const checkboxes = list.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(cb => { cb.checked = true; selectionSet.add(cb.value); });
  });
  clearBtn.addEventListener('click', () => {
    selectionSet.clear();
    const checkboxes = list.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(cb => { cb.checked = false; });
  });

  applyBtn.addEventListener('click', () => {
    const newFilters = { ...state.filters };
    if (selectionSet.size === 0) {
      delete newFilters[columnIndex];
    } else {
      newFilters[columnIndex] = Array.from(selectionSet);
    }
    sendMessage({ type: 'setFilters', filters: newFilters });
    closeFilterDropdown();
  });

  searchBox.focus();
}
