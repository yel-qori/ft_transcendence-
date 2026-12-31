import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

// Set this only for a disposable Compose project. The test creates accounts and job data.
const baseURL = process.env.KHDIMALINK_TEST_URL;
test.skip(!baseURL, 'Set KHDIMALINK_TEST_URL to the disposable HTTPS gateway');
test.use({ baseURL, ignoreHTTPSErrors: true });

const jobs = '/api/company-jobs';
const hiring = '/micro-services/hiring/api';

async function register(api: APIRequestContext, role: 'RECRUITER' | 'CANDIDATE') {
  const email = `notifications-${randomUUID()}@example.test`;
  const password = randomUUID();
  const auth = '/micro-services/identity/auth';
  await expect(await api.post(auth + '/register', {
    data: { email, password, role, firstName: 'Test', lastName: 'Recipient' },
  })).toBeOK();
  const login = await api.post(auth + '/login', { data: { email, password } });
  await expect(login).toBeOK();
  const { user, accessToken } = await login.json();
  return { email, id: user.id, headers: { Authorization: 'Bearer ' + accessToken } };
}

async function openNotification(page: Page, title: string, icon: string, destination: string) {
  const bell = page.getByRole('button', { name: 'Notifications', exact: true });
  await expect(bell.locator('.bg-red-500')).toBeVisible({ timeout: 10000 });
  await bell.click();
  const item = page.getByRole('dialog').getByRole('button').filter({ hasText: title }).first();
  await expect(item.locator('.material-symbols-outlined')).toHaveText(icon);
  const read = page.waitForResponse(r => r.url().endsWith('/read') && r.request().method() === 'PATCH');
  await item.click();
  expect((await read).ok()).toBe(true);
  await expect(page).toHaveURL(destination);
  await expect(bell.locator('.bg-red-500')).toHaveCount(0);
}

test('live company invitations and removal remain accessible without membership', async ({ page, request }) => {
  const owner = await register(request, 'RECRUITER');
  const recruiter = await register(page.request, 'RECRUITER');
  const created = await request.post(jobs + '/companies', {
    headers: owner.headers, data: {
      name: 'Atlas Studio', description: 'Test workspace', industry: 'Technology',
      companySize: '1-10', country: 'Morocco', city: 'Rabat',
    },
  });
  await expect(created).toBeOK();
  const { company } = await created.json();
  await page.goto('/recruiter/setup');
  await expect(page.getByText('Recruiter Account Setup')).toBeVisible();
  await expect(await request.post(jobs + '/companies/me/invitations', {
    headers: owner.headers, data: { email: recruiter.email },
  })).toBeOK();
  await openNotification(page, 'Company Invitation', 'mail', '/recruiter/setup/invitations');
  await expect(page.getByRole('heading', { name: company.name })).toBeVisible();
  await page.getByRole('button', { name: 'Accept Invitation' }).click();
  await expect(page).toHaveURL('/recruiter/jobs');
  await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
  await expect(await request.delete(`${jobs}/companies/${company.id}/members/${recruiter.id}`, {
    headers: owner.headers,
  })).toBeOK();
  await expect(page).toHaveURL('/recruiter/setup', { timeout: 10000 });
  await page.getByRole('link', { name: 'Check Invitations' }).click();
  await expect(page.getByText('No pending invitations')).toBeVisible();
  await openNotification(page, 'Company Membership Removed', 'person_remove', '/recruiter/setup');
  expect((await page.request.get(jobs + '/companies/me', { headers: recruiter.headers })).status()).toBe(404);

  await page.getByRole('link', { name: 'Check Invitations' }).click();
  await expect(page.getByText('No pending invitations')).toBeVisible();
  await expect(await request.post(jobs + '/companies/me/invitations', {
    headers: owner.headers, data: { email: recruiter.email },
  })).toBeOK();
  await expect(page.getByRole('heading', { name: company.name })).toBeVisible({ timeout: 10000 });
});

test('application alerts link to the right record and refresh an open detail page', async ({ page, request }) => {
  const owner = await register(request, 'RECRUITER');
  const candidate = await register(page.request, 'CANDIDATE');
  const headers = owner.headers;
  await expect(await request.post(jobs + '/companies', {
    headers, data: {
      name: 'Atlas Studio', description: 'Test workspace', industry: 'Technology',
      companySize: '1-10', country: 'Morocco', city: 'Rabat',
    },
  })).toBeOK();
  const cv = await page.request.post(hiring + '/cvs', {
    headers: candidate.headers,
    multipart: { file: { name: 'test.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') } },
  });
  await expect(cv).toBeOK();
  const cvId = (await cv.json()).id;
  await page.goto('/candidate/applications');
  for (const decision of ['Accepted', 'Rejected']) {
    const job = await request.post(jobs + '/recruiter/jobs', {
      headers, data: {
        title: 'Test role ' + decision, description: 'Test opening', location: 'Rabat',
        workMode: 'REMOTE', jobType: 'FULL_TIME', responsibilities: ['Build APIs'], requirements: ['TypeScript'],
      },
    });
    await expect(job).toBeOK();
    const jobId = (await job.json()).id;
    await expect(await request.post(`${jobs}/recruiter/jobs/${jobId}/publish`, { headers })).toBeOK();
    const application = await page.request.post(hiring + '/applications', {
      headers: candidate.headers, data: { jobId, cvId },
    });
    await expect(application).toBeOK();
    const { id } = await application.json();
    const path = '/candidate/applications/' + id;
    const change = async (status: string) => {
      await expect(await request.patch(`${hiring}/recruiter/applications/${id}/status`, { headers, data: { status } })).toBeOK();
    };
    if (decision === 'Accepted') {
      await change('SHORTLISTED');
      await openNotification(page, 'Application Shortlisted', 'playlist_add_check', path);
      await expect(page.locator('main').getByText('Shortlisted', { exact: true }).first()).toBeVisible();
      await change('INTERVIEW');
    }
    await change(decision.toUpperCase());
    if (decision === 'Accepted') {
      await expect(page.locator('main').getByText(decision, { exact: true }).first()).toBeVisible();
    }
    await openNotification(page, 'Application ' + decision, decision === 'Accepted' ? 'check_circle' : 'cancel', path);
    await expect(page.locator('main').getByText(decision, { exact: true }).first()).toBeVisible();
  }
});
