/**
 * @file src/types/express.d.ts
 * @summary Declaration merging to extend Express Request with authenticated merchant context.
 * 
 * Purpose:
 *   [Step 36] Extends Express.Request interface to include the `user` property containing
 *   the authenticated merchant's AuthContext (authUserId, merchantId, email, role).
 */

import { AuthContext } from '../modules/auth/auth.interface.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthContext;
    }
  }
}

export {};
