// e2e/app/asset-inventory-stock.spec.js
const { test, expect } = require('@playwright/test');

test.describe('Kho', () => {
  test('admin can record an opening balance and see it reflected in stock', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'Vinhdx', role: 'admin' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, managementType: 'consumable', name: 'Giấy vệ sinh', defaultUnit: 'cuộn' }]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, locationType: 'warehouse', name: 'BP - Buồng phòng' }]) }));

    let stock = [];
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stock) }));
    await page.route('**/api/asset-inventory-transactions', (route) => {
      if (route.request().method() === 'POST') {
        stock = [{ categoryId: 1, locationId: 1, categoryName: 'Giấy vệ sinh', managementType: 'consumable', unit: 'cuộn', locationName: 'BP - Buồng phòng', quantity: 20, sach: 0, capDung: 0, ban: 0, dangGiat: 0 }];
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#stockTable tbody')).toBeEmpty();
    await page.click('#openTransactionFormBtn');
    await page.selectOption('#movementTypeSelect', 'single:opening');
    await page.selectOption('#transactionCategorySelect', '1');
    await page.selectOption('#transactionLocationSelect', '1');
    await page.fill('input[name="quantity"]', '20');
    await page.click('#transactionForm button[type="submit"]');
    await expect(page.locator('#stockTable tbody')).toContainText('Giấy vệ sinh');
    await expect(page.locator('#stockTable tbody')).toContainText('20');
  });

  test('a non-admin role sees the ghi phiếu button but not nhập lô mới', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'le_tan', role: 'reception' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#openTransactionFormBtn')).toBeVisible();
    await expect(page.locator('#openLotFormBtn')).toBeHidden();
  });

  test('an observer sees neither write button', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'quan_sat', role: 'observer' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#openTransactionFormBtn')).toBeHidden();
    await expect(page.locator('#openLotFormBtn')).toBeHidden();
  });

  test('redirects to login when not authenticated', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401 }));
    await page.goto('/admin/asset-inventory-stock.html');
    await page.waitForURL('**/admin/');
  });
});
