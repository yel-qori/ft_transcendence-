import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { io } from 'socket.io-client';

const database = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/unknown');
assert.equal(database.pathname, '/khdimalink_communication_test', 'Run only in the disposable deletion test stack');
const identity = 'http://identity:3000';
const jobs = 'http://company-jobs:3000/api/company-jobs';
const hiring = 'http://hiring:3000';
const communication = 'http://communication:3000';
const notification = 'http://notification:3000';
const password = randomUUID();

async function call(base, path, expected, { token, method = 'GET', body, cookie } = {}) {
    const response = await fetch(base + path, {
        method,
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(cookie && { Cookie: cookie }),
            ...(body && !(body instanceof FormData) && { 'Content-Type': 'application/json' }),
        },
        body: body instanceof FormData || !body ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`);
    return { data: result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function account(role, email = `delete-test-${randomUUID()}@example.com`) {
    await call(identity, '/auth/register', 201, {
        method: 'POST', body: { email, password, role, firstName: 'Deletion', lastName: 'Fixture' },
    });
    const login = await call(identity, '/auth/login', 200, { method: 'POST', body: { email, password } });
    return { email, id: login.data.user.id, token: login.data.accessToken, cookie: login.cookie };
}

const remove = (actor, expected = 204, body = { confirm: 'DELETE' }) =>
    call(identity, '/auth/me', expected, { token: actor.token, method: 'DELETE', body });

const owner = await account('RECRUITER');
const recruiter = await account('RECRUITER');
const candidate = await account('CANDIDATE');

const { data: workspace } = await call(jobs, '/companies', 201, {
    token: owner.token, method: 'POST', body: {
        name: 'Deletion Test Company', description: 'Disposable test fixture', industry: 'Technology',
        companySize: '1-10', country: 'Morocco', city: 'Rabat',
    },
});

await remove(owner, 409);
await call(jobs, '/companies/me', 200, { token: owner.token });
console.log('PASS last owner blocked and retains account and company access');

await remove(candidate, 400, { confirm: 'DELETE', userId: recruiter.id });
await remove(candidate, 400, { confirm: false });
await call(identity, '/auth/me', 200, { token: recruiter.token });
console.log('PASS explicit confirmation required and target override rejected');

const invite = await call(jobs, '/companies/me/invitations', 201, {
    token: owner.token, method: 'POST', body: { email: recruiter.email },
});
await call(jobs, `/invitations/${invite.data.invitation.id}/accept`, 200, { token: recruiter.token, method: 'PATCH' });
await remove(recruiter);
await call(identity, '/auth/me', 401, { token: recruiter.token });
await call(jobs, '/companies/me', 401, { token: recruiter.token });
await call(hiring, '/api/recruiter/company', 401, { token: recruiter.token });
const team = await call(jobs, `/companies/${workspace.company.id}/members`, 200, { token: owner.token });
assert.deepEqual(team.data.members.map(member => member.identityUserId), [owner.id]);
const newRecruiter = await account('RECRUITER', recruiter.email);
assert.notEqual(newRecruiter.id, recruiter.id);
await call(jobs, '/companies/me', 404, { token: newRecruiter.token });
console.log('PASS recruiter deletion removes membership and revokes old JWT');

await call(identity, '/candidates/me', 200, {
    token: candidate.token, method: 'PATCH', body: { summary: 'Profile to erase' },
});
const job = await call(jobs, '/recruiter/jobs', 201, {
    token: owner.token, method: 'POST', body: {
        title: 'Test role', description: 'Disposable test job', location: 'Rabat',
        workMode: 'REMOTE', jobType: 'FULL_TIME', responsibilities: ['Build APIs'], requirements: ['TypeScript'],
    },
});
await call(jobs, `/recruiter/jobs/${job.data.id}/publish`, 200, { token: owner.token, method: 'POST' });
const pdf = new FormData();
pdf.append('file', new Blob(['%PDF-1.4\n%%EOF\n'], { type: 'application/pdf' }), 'fixture.pdf');
const cv = await call(hiring, '/api/cvs', 201, { token: candidate.token, method: 'POST', body: pdf });
const spare = await call(hiring, '/api/cvs', 201, { token: candidate.token, method: 'POST', body: pdf });
const application = await call(hiring, '/api/applications', 201, {
    token: candidate.token, method: 'POST', body: { jobId: job.data.id, cvId: cv.data.id, applicationNote: 'Erase this test note' },
});
const applicationId = application.data.id;
await call(hiring, `/api/recruiter/applications/${applicationId}/status`, 200, {
    token: owner.token, method: 'PATCH', body: { status: 'SHORTLISTED' },
});

async function connect(base, token) {
    const socket = io(base, { auth: { token }, reconnection: false, timeout: 4000 });
    try {
        await Promise.race([
            once(socket, 'connect'),
            once(socket, 'connect_error').then(([error]) => { throw error; }),
        ]);
        return socket;
    } catch (error) {
        socket.disconnect();
        throw error;
    }
}

const chatSocket = await connect(communication, candidate.token);
const alertsSocket = await connect(notification, candidate.token);
const ownerSocket = await connect(communication, owner.token);
try {
    const joined = await chatSocket.timeout(4000).emitWithAck('conversation:join', { applicationId });
    assert.equal(joined.ok, true);
    const sent = await chatSocket.timeout(4000).emitWithAck('chat:send', { applicationId, text: 'Erase this test message' });
    assert.equal(sent.ok, true);
    assert.equal((await ownerSocket.timeout(4000).emitWithAck('conversation:join', { applicationId })).ok, true);
    assert.equal((await ownerSocket.timeout(4000).emitWithAck('chat:send', { applicationId, text: 'Keep this recruiter message' })).ok, true);
    let alerts;
    for (let attempt = 0; attempt < 40; attempt++) {
        alerts = (await call(notification, '/notifications/candidate', 200, { token: candidate.token })).data.items;
        if (alerts.some(item => item.type === 'NEW_MESSAGE')) break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(alerts.some(item => item.type === 'NEW_MESSAGE'), 'Expected a saved alert before erasure');
    const disconnects = Promise.all([
        once(chatSocket, 'disconnect', { signal: AbortSignal.timeout(10000) }),
        once(alertsSocket, 'disconnect', { signal: AbortSignal.timeout(10000) }),
    ]);
    await remove(candidate);
    await remove(candidate);
    await call(identity, '/auth/me', 401, { token: candidate.token });
    await call(identity, '/auth/refresh', 401, { method: 'POST', cookie: candidate.cookie });
    await call(hiring, '/api/cvs', 401, { token: candidate.token });
    await call(communication, '/api/conversations', 401, { token: candidate.token });
    await call(notification, '/notifications/candidate', 401, { token: candidate.token });
    await disconnects;
    await assert.rejects(connect(communication, candidate.token), /Authentication failed/);
    await assert.rejects(connect(notification, candidate.token), /Unauthorized/);
    const stored = await call(hiring, `/api/recruiter/applications/${applicationId}`, 200, { token: owner.token });
    assert.equal(stored.data.cv, null);
    assert.equal(stored.data.application.applicationNote, null);
    const replacement = await account('CANDIDATE', candidate.email);
    assert.notEqual(replacement.id, candidate.id);
    await remove(candidate);
    await call(identity, '/auth/refresh', 200, { method: 'POST', cookie: replacement.cookie });
    assert.deepEqual((await call(hiring, '/api/cvs', 200, { token: replacement.token })).data, []);
    assert.deepEqual((await call(hiring, '/api/applications/me', 200, { token: replacement.token })).data.applications, []);
    assert.deepEqual((await call(communication, '/api/conversations', 200, { token: replacement.token })).data.conversations, []);
    assert.deepEqual((await call(notification, '/notifications/candidate', 200, { token: replacement.token })).data.items, []);
    console.log('ERASURE_FIXTURE', JSON.stringify({ oldId: candidate.id, newId: replacement.id, applicationId, cvId: cv.data.id, spareId: spare.data.id }));
    console.log('PASS candidate erasure, fresh UUID, retry, session and socket revocation');

} finally {
    chatSocket.disconnect();
    alertsSocket.disconnect();
    ownerSocket.disconnect();
}

// Keep the recruiter who wrote the historical message out of the owner race.
const firstOwner = await account('RECRUITER');
const raceCompany = (await call(jobs, '/companies', 201, {
    token: firstOwner.token, method: 'POST', body: {
        name: 'Owner Race Test Company', description: 'Disposable test fixture', industry: 'Technology',
        companySize: '1-10', country: 'Morocco', city: 'Rabat',
    },
})).data.company;
const secondOwner = await account('RECRUITER');
const secondInvite = await call(jobs, '/companies/me/invitations', 201, {
    token: firstOwner.token, method: 'POST', body: { email: secondOwner.email },
});
await call(jobs, `/invitations/${secondInvite.data.invitation.id}/accept`, 200, { token: secondOwner.token, method: 'PATCH' });
await call(jobs, `/companies/${raceCompany.id}/members/${secondOwner.id}`, 200, {
    token: firstOwner.token, method: 'PATCH', body: { role: 'OWNER' },
});

const competingDeletes = await Promise.all([firstOwner, secondOwner].map(async actor => ({
    actor,
    response: await fetch(identity + '/auth/me', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
        signal: AbortSignal.timeout(10000),
    }),
})));
assert.deepEqual(competingDeletes.map(({ response }) => response.status).sort(), [204, 409]);
const remaining = competingDeletes.find(({ response }) => response.status === 409).actor;
const finalTeam = await call(jobs, `/companies/${raceCompany.id}/members`, 200, { token: remaining.token });
assert.deepEqual(finalTeam.data.members.map(member => [member.identityUserId, member.role]), [[remaining.id, 'OWNER']]);
console.log('PASS concurrent owner deletions retain exactly one owner');
