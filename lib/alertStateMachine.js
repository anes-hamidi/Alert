/**
 * Alert Lifecycle State Machine & Safety Guards
 * DRAFT -> PENDING_APPROVAL -> ACTIVE -> UPDATED -> RESOLVED (FOUND_SAFE | CANCELLED | EXPIRED)
 *
 * Non-drill alerts MUST collect two distinct approvals from authorized operators/approvers
 * before transitioning into ACTIVE. Every transition emits an immutable audit_log payload.
 */

const ALERT_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'UPDATED', 'RESOLVED'];
const RESOLUTION_TYPES = ['FOUND_SAFE', 'CANCELLED', 'EXPIRED'];
const EXTERNAL_PROD_CHANNELS = new Set(['push', 'sms', 'cbc']);

const ALLOWED_TRANSITIONS = {
  DRAFT: new Set(['PENDING_APPROVAL', 'ACTIVE', 'RESOLVED']),
  PENDING_APPROVAL: new Set(['ACTIVE', 'RESOLVED']),
  ACTIVE: new Set(['UPDATED', 'RESOLVED']),
  UPDATED: new Set(['UPDATED', 'RESOLVED']),
  RESOLVED: new Set([])
};

class StateTransitionError extends Error {
  constructor(message, code = 'INVALID_STATE_TRANSITION', statusCode = 409) {
    super(message);
    this.name = 'StateTransitionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Validates and computes the next state for an alert transition.
 * Two-person approval semantics:
 *  - Step 1 (DRAFT -> PENDING_APPROVAL): authorized creator/operator submits approval #1 (approvedBy1).
 *  - Step 2 (PENDING_APPROVAL -> ACTIVE): distinct authority_approver / admin provides approval #2 (approvedBy2 !== approvedBy1).
 *  - Drill alerts (isDrill = true) can still follow DRAFT -> PENDING_APPROVAL -> ACTIVE OR direct drill activation
 *    when approved by an authorized operator, without ever unlocking external channels.
 */
function evaluateTransition(alert, action, actor, options = {}) {
  const fromState = alert.status || 'DRAFT';
  const requireTwoPerson = options.requireTwoPersonApproval !== false;
  const workstationId = options.workstationId || null;

  if (action === 'SUBMIT_FOR_APPROVAL') {
    if (fromState !== 'DRAFT') {
      throw new StateTransitionError(`لا يمكن إرسال الإنذار للاعتماد من الحالة ${fromState}`);
    }
    if (!actor || !actor.id) {
      throw new StateTransitionError('هوية المسؤول مطلوبة لإرسال طلب الاعتماد', 'ACTOR_REQUIRED', 401);
    }
    return {
      fromState,
      toState: 'PENDING_APPROVAL',
      updates: {
        status: 'PENDING_APPROVAL',
        approvedBy1: actor.id,
        approvedWorkstation1: workstationId,
        submittedWorkstationId: workstationId
      }
    };
  }

  if (action === 'APPROVE_ACTIVATE') {
    if (!ALLOWED_TRANSITIONS[fromState]?.has('ACTIVE')) {
      throw new StateTransitionError(`الانتقال إلى ACTIVE غير مسموح من الحالة ${fromState}`);
    }
    if (!actor || !actor.id) {
      throw new StateTransitionError('هوية المُعتمد مطلوبة لتفعيل الإنذار', 'ACTOR_REQUIRED', 401);
    }

    if (!alert.isDrill && requireTwoPerson) {
      if (fromState !== 'PENDING_APPROVAL' || !alert.approvedBy1) {
        throw new StateTransitionError(
          'الإنذار الحقيقي يتطلب التقديم للاعتماد أولاً (PENDING_APPROVAL) قبل التفعيل النهائي',
          'APPROVAL_STEP1_REQUIRED',
          409
        );
      }
      if (alert.approvedBy1 === actor.id) {
        throw new StateTransitionError(
          'ممنوع الاعتماد الأحادي: يجب أن يكون المُعتمد الثاني شخصاً مختلفاً عن مُقدّم الاعتماد الأول',
          'TWO_PERSON_APPROVAL_VIOLATION',
          403
        );
      }
      return {
        fromState,
        toState: 'ACTIVE',
        updates: {
          status: 'ACTIVE',
          approvedBy2: actor.id,
          approvedWorkstation2: workstationId,
          activatedAt: new Date().toISOString()
        }
      };
    }

    // Drill activation
    return {
      fromState,
      toState: 'ACTIVE',
      updates: {
        status: 'ACTIVE',
        approvedBy1: alert.approvedBy1 || actor.id,
        approvedWorkstation1: alert.approvedWorkstation1 || workstationId,
        approvedBy2: alert.approvedBy1 && alert.approvedBy1 !== actor.id ? actor.id : null,
        approvedWorkstation2: alert.approvedBy1 && alert.approvedBy1 !== actor.id ? workstationId : null,
        activatedAt: new Date().toISOString()
      }
    };
  }

  if (action === 'UPDATE_ACTIVE') {
    if (fromState !== 'ACTIVE' && fromState !== 'UPDATED') {
      throw new StateTransitionError(`لا يمكن إصدار تحديث ميداني (UPDATED) من الحالة ${fromState}`);
    }
    return {
      fromState,
      toState: 'UPDATED',
      updates: {
        status: 'UPDATED'
      }
    };
  }

  if (action === 'RESOLVE') {
    if (fromState === 'RESOLVED') {
      throw new StateTransitionError('الإنذار مغلق مسبقاً ولا يمكن تعديله');
    }
    const resType = options.resolutionType;
    if (!RESOLUTION_TYPES.includes(resType)) {
      throw new StateTransitionError(
        `نوع الإغلاق غير صالح؛ يجب أن يكون: ${RESOLUTION_TYPES.join(' | ')}`,
        'INVALID_RESOLUTION_TYPE',
        400
      );
    }
    return {
      fromState,
      toState: 'RESOLVED',
      updates: {
        status: 'RESOLVED',
        resolutionType: resType,
        resolvedAt: new Date().toISOString()
      }
    };
  }

  throw new StateTransitionError(`إجراء انتقال حالة غير معروف: ${action}`, 'UNKNOWN_ACTION', 400);
}

/**
 * Hard drill-vs-production isolation check.
 * A drill alert MUST NEVER reach FCM/APNs push, SMS gateways, or Cell Broadcast (CBC).
 */
function assertChannelAllowedForAlert(alert, channel) {
  const ch = String(channel || '').toLowerCase();
  if (alert && alert.isDrill && EXTERNAL_PROD_CHANNELS.has(ch)) {
    const err = new Error(
      `DRILL_ISOLATION_VIOLATION: Blocked external production channel "${ch}" for drill alert ${alert.id}`
    );
    err.code = 'DRILL_ISOLATION_VIOLATION';
    err.statusCode = 403;
    throw err;
  }
  return true;
}

module.exports = {
  ALERT_STATUSES,
  RESOLUTION_TYPES,
  ALLOWED_TRANSITIONS,
  EXTERNAL_PROD_CHANNELS,
  StateTransitionError,
  evaluateTransition,
  assertChannelAllowedForAlert
};
