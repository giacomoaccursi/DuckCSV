/**
 * Services container — groups all backend services for easy passing.
 * Panels receive this instead of 6+ individual parameters.
 */

import { DuckDbEngine } from './DuckDbEngine';
import { QueryHistoryService } from './QueryHistoryService';

export interface Services {
  engine: DuckDbEngine;
  queryHistory: QueryHistoryService;
}
