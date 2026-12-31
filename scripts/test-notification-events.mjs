import { connect as broker } from 'amqplib';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { io } from 'socket.io-client';

const database = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/unknown');
assert.equal(database.pathname, '/khdimalink_notification_test', 'Run only in the disposable notification test stack');
const identity = 'http://identity:3000';
const jobs = 'http://company-jobs:3000/api/company-jobs';
const hiring = 'http://hiring:3000';
const notification = 'http://notification:3000';
const password = randomUUID();

async function call(base, path, expected, { token, method = 'GET', body, tag } = {}) {
    const response = await fetch(base + path, {
        method,
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(tag && { 'If-Match': tag }),
            ...(body && !(body instanceof FormData) && { 'Content-Type': 'application/json' }),
        },
        body: body instanceof FormData || !body ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`);
    return { data: result, tag: response.headers.get('Membership-ETag') };
}

async function account(role, email = `event-test-${randomUUID()}@example.com`) {
    await call(identity, '/auth/register', 201, {
        method: 'POST', body: { email, password, role, firstName: 'Notification', lastName: 'Fixture' },
    });
    const login = await call(identity, '/auth/login', 200, { method: 'POST', body: { email, password } });
    return { role, live: [], email, id: login.data.user.id, token: login.data.accessToken };
}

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

const owner = await account('RECRUITER');
const recruiter = await account('RECRUITER');
const candidate = await account('CANDIDATE');

const { data: workspace } = await call(jobs, '/companies', 201, {
    token: owner.token, method: 'POST', body: {
        name: 'Notification Test Company', description: 'Disposable test fixture', industry: 'Technology',
        companySize: '1-10', country: 'Morocco', city: 'Rabat',
    },
});

const pdf = new FormData();
pdf.append('file', new Blob(['%PDF-1.4\n%%EOF\n'], { type: 'application/pdf' }), 'fixture.pdf');
const cv = await call(hiring, '/api/cvs', 201, { token: candidate.token, method: 'POST', body: pdf });

async function apply() {
    const job = await call(jobs, '/recruiter/jobs', 201, {
        token: owner.token, method: 'POST', body: {
            title: 'Test role', description: 'Disposable test job', location: 'Rabat',
            workMode: 'REMOTE', jobType: 'FULL_TIME', responsibilities: ['Build APIs'], requirements: ['TypeScript'],
        },
    });
    await call(jobs, `/recruiter/jobs/${job.data.id}/publish`, 200, { token: owner.token, method: 'POST' });
    const application = await call(hiring, '/api/applications', 201, {
        token: candidate.token, method: 'POST', body: { jobId: job.data.id, cvId: cv.data.id, applicationNote: 'private note' },
    });
    return application.data.id;
}

const companyId = String(workspace.company.id);
const members = `/companies/${companyId}/members`;
const invite = (email, expected = 201) => call(jobs, '/companies/me/invitations', expected, {
    token: owner.token, method: 'POST', body: { email },
});
const accept = (actor, id) => call(jobs, `/invitations/${id}/accept`, 200, { token: actor.token, method: 'PATCH' });
const change = (id, status, expected = 200) => call(hiring, `/api/recruiter/applications/${id}/status`, expected, {
    token: owner.token, method: 'PATCH', body: { status },
});
const actors = [];
async function listen(actor) {
    actor.socket = await connect(notification, actor.token);
    actor.socket.on('notification:new', item => actor.live.push(item));
    actors.push(actor);
}
const topics = {
    'application.shortlisted': 'APPLICATION_SHORTLISTED',
    'application.accepted': 'APPLICATION_ACCEPTED',
    'application.rejected': 'APPLICATION_REJECTED',
    'company.invitation.created': 'COMPANY_INVITATION_CREATED',
    'company.member.removed': 'COMPANY_MEMBER_REMOVED',
};
const expected = [];
const received = [];
const connection = await broker(process.env.RABBITMQ_URL);
const channel = await connection.createConfirmChannel();
const { queue } = await channel.assertQueue('', { exclusive: true });
for (const key of Object.keys(topics)) await channel.bindQueue(queue, 'hireflow.events', key);
await channel.consume(queue, message => {
    if (message) received.push({ key: message.fields.routingKey, event: JSON.parse(message.content) });
}, { noAck: true });

async function verify(actor, type, data) {
    const matches = item => item.type === type && Object.entries(data).every(([k, v]) => item.data[k] === v);
    for (let i = 0; i < 100 && !actor.live.some(matches); i++) await delay(100);
    const item = actor.live.find(matches);
    assert.ok(item, `missing live ${type} ${JSON.stringify(data)}`);
    const path = '/notifications/' + actor.role.toLowerCase();
    const { data: inbox } = await call(notification, path, 200, { token: actor.token });
    assert.deepEqual(inbox.items.filter(matches), [item]);
    assert.ok(item.body.includes(workspace.company.name));
    expected.push({ actor, item, matches });
    if (type === 'COMPANY_MEMBER_REMOVED') {
        await call(notification, path + '/' + item.id + '/read', 404, { token: owner.token, method: 'PATCH' });
        await call(notification, path + '/' + item.id + '/read', 200, { token: actor.token, method: 'PATCH' });
    }
    console.log('PASS live and persisted', type, data);
}

try {
    for (const actor of [owner, recruiter, candidate]) await listen(actor);
    await invite(candidate.email, 409);
    const invitationId = (await invite(recruiter.email)).data.invitation.id;
    await invite(recruiter.email, 409);
    await verify(recruiter, 'COMPANY_INVITATION_CREATED', { companyId, invitationId });
    await accept(recruiter, invitationId);
    const remove = expected => call(jobs, members + '/' + recruiter.id, expected, { method: 'DELETE', token: owner.token });
    await remove(204);
    await remove(404);
    await call(jobs, '/companies/me', 404, { token: recruiter.token });
    await verify(recruiter, 'COMPANY_MEMBER_REMOVED', { companyId });

    const email = `pending-${randomUUID()}@example.com`;
    const pending = (await invite(email)).data.invitation;
    assert.equal(pending.status, 'PENDING');
    await invite(email, 409);
    const late = await account('RECRUITER', email);
    await listen(late);
    assert.equal((await call(notification, '/notifications/recruiter', 200, { token: late.token })).data.items.length, 0);
    const list = await call(jobs, '/invitations/me', 200, { token: late.token });
    assert.deepEqual(list.data.invitations, [], 'unverified signup cannot claim a pre-registration invitation');
    await call(jobs, `/invitations/${pending.id}/cancel`, 200, { token: owner.token, method: 'PATCH' });
    const direct = (await invite(email)).data.invitation;
    await verify(late, 'COMPANY_INVITATION_CREATED', { companyId, invitationId: direct.id });
    await accept(late, direct.id);
    const membership = await call(jobs, '/companies/me', 200, { token: late.token });
    await call(jobs, '/companies/me/membership', 204, { method: 'DELETE', token: late.token, tag: membership.tag });

    for (const [from, decision] of [
        ['UNDER_REVIEW', 'REJECTED'], ['SHORTLISTED', 'REJECTED'],
        ['INTERVIEW', 'REJECTED'], ['INTERVIEW', 'ACCEPTED'],
        ['COMPLETED', 'REJECTED'], ['COMPLETED', 'ACCEPTED'],
    ]) {
        const id = await apply();
        const data = { applicationId: String(id) };
        await change(id, 'ACCEPTED', 409);
        if (from !== 'UNDER_REVIEW') {
            await change(id, 'SHORTLISTED');
            await change(id, 'SHORTLISTED', 409);
            await verify(candidate, 'APPLICATION_SHORTLISTED', data);
        }
        if (from === 'COMPLETED') {
            const { data: interview } = await call(hiring, '/api/interviews', 201, {
                token: owner.token, method: 'POST', body: {
                    applicationId: id, date: new Date(Date.now() + 86400000 * 3).toISOString().slice(0, 10),
                    time: '11:00', timezone: 'GMT', durationMinutes: 30, format: 'IN_PERSON', location: 'Office',
                },
            });
            const path = '/api/interviews/' + interview.id;
            await call(hiring, path + '/complete', 200, { token: owner.token, method: 'POST' });
            await call(hiring, path + '/decision', 200, { token: owner.token, method: 'POST', body: { decision } });
        } else {
            if (from === 'INTERVIEW') await change(id, 'INTERVIEW');
            await change(id, decision);
        }
        await change(id, decision, 409);
        await verify(candidate, 'APPLICATION_' + decision, data);
    }
    const last = (await invite(recruiter.email)).data.invitation;
    await verify(recruiter, 'COMPANY_INVITATION_CREATED', { companyId, invitationId: last.id });
    await accept(recruiter, last.id);
    const { tag } = await call(jobs, '/companies/me', 200, { token: owner.token });
    await call(jobs, '/companies/me', 204, { token: owner.token, method: 'DELETE', tag });
    await delay(1600);
    assert.equal(received.length, expected.length);
    // Stop observing before replaying through the original exchange bindings.
    await channel.deleteQueue(queue);
    assert.equal(new Set(received.map(({ event }) => event.eventId)).size, expected.length);
    for (const { key, event } of received) {
        const fields = key.startsWith('application.')
            ? ['applicationId', 'candidateUserId', 'jobTitle', 'companyName']
            : ['companyId', 'companyName', 'recruiterUserId', key.includes('invitation') ? 'invitationId' : 'membershipId'];
        assert.deepEqual(Object.keys(event.payload).sort(), fields.sort());
        const recipient = event.payload.candidateUserId ?? event.payload.recruiterUserId;
        assert.ok(expected.some(e => e.actor.id === recipient && e.matches({ type: topics[key], data: event.payload })));
        channel.publish('hireflow.events', key, Buffer.from(JSON.stringify(event)), { persistent: true });
    }
    await channel.waitForConfirms();
    await delay(1200);
    assert.equal((await channel.checkQueue('notification.events')).messageCount, 0);
    for (const actor of actors) {
        const path = '/notifications/' + actor.role.toLowerCase();
        const { data } = await call(notification, path, 200, { token: actor.token });
        const ids = items => items.filter(item => Object.values(topics).includes(item.type)).map(item => item.id).sort();
        const wanted = expected.filter(e => e.actor === actor).map(e => e.item.id).sort();
        assert.deepEqual(ids(actor.live), wanted);
        assert.deepEqual(ids(data.items), wanted);
    }
    console.log('PASS recipient isolation, revocation, failed actions, leave/delete exclusions and redelivery', expected.length);
} finally {
    for (const actor of actors) actor.socket.disconnect();
    await connection.close();
}
