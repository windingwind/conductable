import { ACCESS_SERVICE_KEY, CONDUCTABLE_API_MAJOR, asRequestId, conductableError, fail, isConductableErrorV1, ok, payloadDigest, satisfiesApiRange, } from '@conductable/api-v1';
import { asCursor, asRevision } from '@conductable/api-v1/common';
import { ACCESS_API_VERSION } from '@conductable/api-v1/access';
import { SESSION_SERVICE_KEY, asNativeSessionId, asProviderInstanceId, toSessionId, } from '@conductable/api-v1/session';
import { ORGANIZATION_SERVICE_KEY } from '@conductable/api-v1/organization';
import { MESSAGING_SERVICE_KEY } from '@conductable/api-v1/messaging';
import { COORDINATION_SERVICE_KEY } from '@conductable/api-v1/coordination';
const digest = await payloadDigest({ b: 2, a: 1 });
const sessionId = toSessionId(asProviderInstanceId('dsh:local'), asNativeSessionId('native-1'));
const unsupported = fail(conductableError('UNSUPPORTED', 'host mismatch'));
const accepted = ok({ requestId: asRequestId('req-1'), cursor: asCursor('c-1'), revision: asRevision(1) });
console.log(JSON.stringify({
    major: CONDUCTABLE_API_MAJOR,
    accessApiVersion: ACCESS_API_VERSION,
    keys: [
        ACCESS_SERVICE_KEY,
        SESSION_SERVICE_KEY,
        ORGANIZATION_SERVICE_KEY,
        MESSAGING_SERVICE_KEY,
        COORDINATION_SERVICE_KEY,
    ],
    rangeOk: satisfiesApiRange('1.2.0', '^1.0.0'),
    rangeDenied: satisfiesApiRange('2.0.0', '^1.0.0'),
    digest,
    sessionId,
    acceptedOk: accepted.ok,
    unsupportedErrorValid: !unsupported.ok && isConductableErrorV1(unsupported.error),
}));
