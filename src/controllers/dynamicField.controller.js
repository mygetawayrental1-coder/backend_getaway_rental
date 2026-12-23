const prisma = require('../config/database');
const {RESERVED,HIDEABLE,optionsOf}=require('../services/listingFields.service');

const FIELD_TYPES = ['text', 'number', 'boolean', 'select', 'textarea'];
/** Must match Admin Dynamic Fields sections + website / Flutter listing form. */
const SECTIONS = [
    'basic',
    'location',
    'capacity',
    'pricing',
    'rules',
    'suitability',
    'photos',
    'amenities',
    'calendar',
    'features',
    'details',
    'links',
];

/** Meta row — JSON array of removed listing standard field ids (e.g. s14, s14b, s15). */
const HIDDEN_STD_META_NAME = 'std_hidden_fields';

function parseHiddenStandardIds(allFields) {
    const meta = (allFields || []).find((f) => f.name === HIDDEN_STD_META_NAME);
    if (!meta?.options) return [];
    try {
        const parsed = JSON.parse(meta.options);
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
        return String(meta.options)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
    }
}


function validateFieldName(name) {
    // Alphanumeric and underscores only, must start with a letter
    return /^[a-zA-Z][a-zA-Z0-9_]*$/.test(name);
}

/** Keep the section the admin chose — never silently remap (e.g. capacity → features/details). */
function normalizeSection(section) {
    const raw = section != null ? String(section).trim().toLowerCase() : '';
    if (!raw) return null;
    if (raw === 'pricing_standard') return 'pricing';
    if (raw === 'rules_standard') return 'rules';
    if (SECTIONS.includes(raw)) return raw;
    // Admin-created custom sections (client changes listing form frequently):
    // any safe key becomes a new section rendered on the listing form.
    if (/^[a-z][a-z0-9_]{1,40}$/.test(raw)) return raw;
    return null;
}

const SECTION_LABEL_MAX = 80;
/**
 * Admin-typed section title, case preserved exactly as typed (only the
 * outer whitespace is trimmed) so "Wi-Fi & TV" is not flattened to the
 * machine key "wifi_tv". Returns undefined when not sent, null when
 * cleared/blank, or { error } for an invalid value.
 */
function normalizeSectionLabel(value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') return { error: 'Section title must be text.' };
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > SECTION_LABEL_MAX) return { error: `Section title must be ${SECTION_LABEL_MAX} characters or less.` };
    if (/[\u0000-\u001F\u007F]/.test(trimmed)) return { error: 'Section title contains invalid characters.' };
    return trimmed;
}

/**
 * GET /dynamic-fields
 * Public: Get all active dynamic field definitions
 */
const getDynamicFields = async (req, res) => {
    try {
        const fields = await prisma.dynamicField.findMany({
            where: { isActive: true },
            orderBy: { createdAt: 'asc' },
        });
        res.json({ success: true, data: fields });
    } catch (error) {
        console.error('Get active dynamic fields error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch dynamic fields.' });
    }
};

/**
 * GET /dynamic-fields/listing-config
 * Public: Active custom fields + which listing standard controls are hidden by admin.
 * Standard ids match Admin Dynamic Fields (e.g. s14 nightly, s14b weekend toggle, s15 seasons).
 */
const getListingFormConfig = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const all = await prisma.dynamicField.findMany({
            orderBy: { createdAt: 'asc' },
        });
        const fields = all.filter(
            (f) => f.isActive !== false && f.name !== HIDDEN_STD_META_NAME,
        );
        const hiddenStandards = [...new Set([...parseHiddenStandardIds(all).filter(id=>HIDEABLE.has(id)),...all.filter(f=>!f.isActive&&HIDEABLE.has(f.name)).map(f=>f.name)])];
        res.json({
            success: true,
            data: {
                fields,
                hiddenStandards,
            },
        });
    } catch (error) {
        console.error('Get listing form config error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch listing form config.',
        });
    }
};

/**
 * GET /dynamic-fields/admin
 * Admin Only: Get all dynamic fields (active and inactive)
 */
const adminGetDynamicFields = async (req, res) => {
    try {
        const fields = await prisma.dynamicField.findMany({
            orderBy: { createdAt: 'asc' },
        });
        res.json({ success: true, data: fields });
    } catch (error) {
        console.error('Get admin dynamic fields error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch dynamic fields.' });
    }
};

/**
 * POST /dynamic-fields
 * Admin Only: Create a new dynamic field
 */
const createDynamicField = async (req, res) => {
    try {
        const { name, label, type, options, required, placeholder, section, sectionLabel, isActive } = req.body;

        if (!name || !label || !type) {
            return res.status(400).json({ success: false, message: 'Name, label, and type are required.' });
        }

        const machineName = String(name).trim();
        if (RESERVED.has(machineName) && machineName !== HIDDEN_STD_META_NAME) return res.status(400).json({success:false,message:'This field is reserved for the listing form.'});
        if (!String(label).trim()) return res.status(400).json({success:false,message:'Enter a field label.'});
        if (!validateFieldName(machineName)) {
            return res.status(400).json({
                success: false,
                message: 'Field name must start with a letter and contain only letters, numbers, and underscores (e.g. pet_fee).',
            });
        }

        if (!FIELD_TYPES.includes(type)) {
            return res.status(400).json({
                success: false,
                message: `Field type must be one of: ${FIELD_TYPES.join(', ')}.`,
            });
        }

        if (section == null || String(section).trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Section is required (e.g. capacity, amenities, basic).',
            });
        }
        const activeSection = normalizeSection(section);
        if (!activeSection) return res.status(400).json({success:false,message:"Choose a listing section (letters, numbers, underscores)."});
        const activeSectionLabel = normalizeSectionLabel(sectionLabel);
        if (activeSectionLabel && typeof activeSectionLabel === 'object') return res.status(400).json({success:false,message:activeSectionLabel.error});

        let parsedOptions = null;
        if (machineName===HIDDEN_STD_META_NAME) {
            if(type!=='select'||isActive!==false||required) return res.status(400).json({success:false,message:'Invalid standard field configuration.'});
            const ids=typeof options==='string'?JSON.parse(options):options;
            if(!Array.isArray(ids)||ids.some(x=>!HIDEABLE.has(x)))return res.status(400).json({success:false,message:'Required system fields cannot be hidden.'});
            parsedOptions=JSON.stringify(ids);
        } else if(type==='select') parsedOptions=JSON.stringify(optionsOf(options));

        const field = await prisma.dynamicField.create({
            data: {
                name: machineName,
                label: String(label).trim(),
                type,
                options: parsedOptions,
                required: Boolean(required),
                placeholder: placeholder ? String(placeholder).trim() : null,
                section: activeSection,
                // Meta row is not a visible section; never carry a title.
                sectionLabel: machineName === HIDDEN_STD_META_NAME ? null : (activeSectionLabel ?? null),
                isActive: isActive !== false,
            },
        });

        res.status(201).json({ success: true, data: field });
    } catch (error) {
        if (error.status) return res.status(error.status).json({success:false,message:error.message});
        if (error.code === 'P2002') {
            return res.status(400).json({ success: false, message: 'A field with this name already exists.' });
        }
        console.error('Create dynamic field error:', error);
        res.status(500).json({ success: false, message: 'Failed to create dynamic field.' });
    }
};

/**
 * PUT /dynamic-fields/:id
 * Admin Only: Update an existing dynamic field definition
 */
const updateDynamicField = async (req, res) => {
    try {
        const { id } = req.params;
        const { label, type, options, required, placeholder, section, sectionLabel, isActive } = req.body;

        const existing = await prisma.dynamicField.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Dynamic field not found.' });
        }

        const updateData = {};
        if (label !== undefined) { if(!String(label).trim())return res.status(400).json({success:false,message:"Enter a field label."}); updateData.label = String(label).trim(); }
        
        if (type !== undefined) {
            if (!FIELD_TYPES.includes(type)) {
                return res.status(400).json({
                    success: false,
                    message: `Field type must be one of: ${FIELD_TYPES.join(', ')}.`,
                });
            }
            updateData.type = type;
        }

        const finalType=type||existing.type;
        if(existing.name===HIDDEN_STD_META_NAME){
            const ids=typeof options==='string'?JSON.parse(options):options;
            if(finalType!=='select'||isActive!==false||required||!Array.isArray(ids)||ids.some(x=>!HIDEABLE.has(x)))return res.status(400).json({success:false,message:'Required system fields cannot be hidden.'});
            updateData.options=JSON.stringify(ids);
        }else if(finalType==='select')updateData.options=JSON.stringify(optionsOf(options===undefined?existing.options:options));
        else updateData.options=null;

        if (required !== undefined) updateData.required = Boolean(required);
        if (placeholder !== undefined) updateData.placeholder = placeholder ? String(placeholder).trim() : null;
        if (section !== undefined) {
            const selected=normalizeSection(section);
            if (!selected) return res.status(400).json({success:false,message:"Choose a listing section (letters, numbers, underscores)."});
            updateData.section=selected;
            // Moving to a different section without a new title must not keep
            // the old section's title; clients derive it from the new key.
            if (selected !== existing.section && sectionLabel === undefined) updateData.sectionLabel=null;
        }
        if (sectionLabel !== undefined) {
            const nextLabel=normalizeSectionLabel(sectionLabel);
            if (nextLabel && typeof nextLabel === 'object') return res.status(400).json({success:false,message:nextLabel.error});
            updateData.sectionLabel = existing.name === HIDDEN_STD_META_NAME ? null : nextLabel;
        }
        if (isActive !== undefined) updateData.isActive = Boolean(isActive);

        const field = await prisma.dynamicField.update({
            where: { id },
            data: updateData,
        });

        res.json({ success: true, data: field });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        console.error('Update dynamic field error:', error);
        res.status(500).json({ success: false, message: 'Failed to update dynamic field.' });
    }
};

/**
 * DELETE /dynamic-fields/:id
 * Admin Only: Delete a dynamic field definition
 */
const deleteDynamicField = async (req, res) => {
    try {
        const { id } = req.params;

        const existing = await prisma.dynamicField.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Dynamic field not found.' });
        }

        if(existing.name===HIDDEN_STD_META_NAME)return res.status(400).json({success:false,message:"Restore fields using the form editor."});
        await prisma.dynamicField.update({where:{id},data:{isActive:false}});

        res.json({ success: true, message: 'Dynamic field archived; recorded listing values preserved.' });
    } catch (error) {
        console.error('Delete dynamic field error:', error);
        res.status(500).json({ success: false, message: 'Failed to delete dynamic field.' });
    }
};

module.exports = {
    normalizeSection,
    normalizeSectionLabel,
    getDynamicFields,
    getListingFormConfig,
    adminGetDynamicFields,
    createDynamicField,
    updateDynamicField,
    deleteDynamicField,
};

