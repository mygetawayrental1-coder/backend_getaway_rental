// DynamicField.sectionLabel: admin-typed section title, case preserved.
const mockPrisma = {
  dynamicField: {
    create: jest.fn(async ({ data }) => ({ id: 'f1', ...data })),
    findUnique: jest.fn(),
    update: jest.fn(async ({ data }) => ({ id: 'f1', ...data })),
  },
};
jest.mock('../../src/config/database', () => mockPrisma);

const {
  normalizeSection,
  normalizeSectionLabel,
  createDynamicField,
  updateDynamicField,
} = require('../../src/controllers/dynamicField.controller');

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

beforeEach(() => jest.clearAllMocks());

describe('normalizeSectionLabel', () => {
  test('preserves case exactly as typed, trims outer whitespace', () => {
    expect(normalizeSectionLabel('  Wi-Fi & TV  ')).toBe('Wi-Fi & TV');
    expect(normalizeSectionLabel('EV Charging (Level 2)')).toBe('EV Charging (Level 2)');
  });
  test('blank/null clears, undefined means not sent', () => {
    expect(normalizeSectionLabel('')).toBeNull();
    expect(normalizeSectionLabel('   ')).toBeNull();
    expect(normalizeSectionLabel(null)).toBeNull();
    expect(normalizeSectionLabel(undefined)).toBeUndefined();
  });
  test('rejects over-long and non-text labels', () => {
    expect(normalizeSectionLabel('x'.repeat(81)).error).toMatch(/80/);
    expect(normalizeSectionLabel('x'.repeat(80))).toHaveLength(80);
    expect(normalizeSectionLabel(42).error).toBeTruthy();
  });
  test('section key itself is still normalized to a machine key', () => {
    expect(normalizeSection('WiFi_TV')).toBe('wifi_tv');
    expect(normalizeSection('Capacity')).toBe('capacity');
  });
});

describe('createDynamicField sectionLabel', () => {
  test('stores the typed title for a custom section', async () => {
    const res = mockRes();
    await createDynamicField(
      { body: { name: 'wifi_speed', label: 'Wi-Fi speed', type: 'text', section: 'WiFi_TV', sectionLabel: ' Wi-Fi & TV ' } },
      res,
    );
    expect(mockPrisma.dynamicField.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ section: 'wifi_tv', sectionLabel: 'Wi-Fi & TV' }),
    });
    expect(res.status).toHaveBeenCalledWith(201);
  });
  test('no label sent stores null (client derives from section)', async () => {
    const res = mockRes();
    await createDynamicField(
      { body: { name: 'pool_depth', label: 'Pool depth', type: 'text', section: 'amenities' } },
      res,
    );
    expect(mockPrisma.dynamicField.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ section: 'amenities', sectionLabel: null }),
    });
  });
  test('over-long label is a 400 and creates nothing', async () => {
    const res = mockRes();
    await createDynamicField(
      { body: { name: 'x_field', label: 'X', type: 'text', section: 'details', sectionLabel: 'y'.repeat(81) } },
      res,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.dynamicField.create).not.toHaveBeenCalled();
  });
});

describe('updateDynamicField sectionLabel', () => {
  const existing = {
    id: 'f1', name: 'wifi_speed', label: 'Wi-Fi speed', type: 'text',
    options: null, section: 'wifi_tv', sectionLabel: 'Wi-Fi & TV',
  };
  test('moving section without a new title clears the stale title', async () => {
    mockPrisma.dynamicField.findUnique.mockResolvedValue(existing);
    await updateDynamicField({ params: { id: 'f1' }, body: { section: 'amenities' } }, mockRes());
    expect(mockPrisma.dynamicField.update).toHaveBeenCalledWith({
      where: { id: 'f1' },
      data: expect.objectContaining({ section: 'amenities', sectionLabel: null }),
    });
  });
  test('moving section with a new title stores it as typed', async () => {
    mockPrisma.dynamicField.findUnique.mockResolvedValue(existing);
    await updateDynamicField(
      { params: { id: 'f1' }, body: { section: 'ev_charging', sectionLabel: 'EV Charging' } },
      mockRes(),
    );
    expect(mockPrisma.dynamicField.update).toHaveBeenCalledWith({
      where: { id: 'f1' },
      data: expect.objectContaining({ section: 'ev_charging', sectionLabel: 'EV Charging' }),
    });
  });
  test('same section without a title leaves the stored title untouched', async () => {
    mockPrisma.dynamicField.findUnique.mockResolvedValue(existing);
    await updateDynamicField({ params: { id: 'f1' }, body: { section: 'WIFI_TV', label: 'Speed' } }, mockRes());
    const data = mockPrisma.dynamicField.update.mock.calls[0][0].data;
    expect(data.section).toBe('wifi_tv');
    expect(data).not.toHaveProperty('sectionLabel');
  });
  test('title-only update preserves case; blank clears it', async () => {
    mockPrisma.dynamicField.findUnique.mockResolvedValue(existing);
    await updateDynamicField({ params: { id: 'f1' }, body: { sectionLabel: 'Wi-Fi, TV & More' } }, mockRes());
    expect(mockPrisma.dynamicField.update.mock.calls[0][0].data.sectionLabel).toBe('Wi-Fi, TV & More');
    await updateDynamicField({ params: { id: 'f1' }, body: { sectionLabel: '  ' } }, mockRes());
    expect(mockPrisma.dynamicField.update.mock.calls[1][0].data.sectionLabel).toBeNull();
  });
});
