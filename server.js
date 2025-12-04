const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const JSZip = require('jszip');
const puppeteer = require('puppeteer');

const app = express();
const PORT = process.env.PORT || 3000;

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB limit
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/epub+zip' ||
            file.originalname.toLowerCase().endsWith('.epub')) {
            cb(null, true);
        } else {
            cb(new Error('Only EPUB files are allowed'));
        }
    }
});

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// EPUB Parser Class
class EPUBParser {
    constructor(epubPath) {
        this.epubPath = epubPath;
        this.zip = null;
        this.metadata = {};
        this.spine = [];
        this.manifest = {};
        this.basePath = '';
        this.images = new Map();
    }

    async parse() {
        const data = fs.readFileSync(this.epubPath);
        this.zip = await JSZip.loadAsync(data);

        // Find container.xml to locate the OPF file
        const containerXml = await this.zip.file('META-INF/container.xml').async('string');
        const opfPath = this.extractOpfPath(containerXml);
        this.basePath = path.dirname(opfPath);

        // Parse OPF file
        const opfContent = await this.zip.file(opfPath).async('string');
        await this.parseOpf(opfContent);

        return this;
    }

    extractOpfPath(containerXml) {
        const match = containerXml.match(/full-path="([^"]+)"/);
        return match ? match[1] : 'OEBPS/content.opf';
    }

    async parseOpf(opfContent) {
        // Extract metadata
        const titleMatch = opfContent.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/i);
        const authorMatch = opfContent.match(/<dc:creator[^>]*>([^<]+)<\/dc:creator>/i);

        this.metadata = {
            title: titleMatch ? titleMatch[1] : 'Untitled',
            author: authorMatch ? authorMatch[1] : 'Unknown'
        };

        // Parse manifest items
        const manifestRegex = /<item\s+[^>]*id="([^"]+)"[^>]*href="([^"]+)"[^>]*media-type="([^"]+)"[^>]*\/?>/gi;
        let match;
        while ((match = manifestRegex.exec(opfContent)) !== null) {
            this.manifest[match[1]] = {
                href: match[2],
                mediaType: match[3]
            };
        }

        // Also try alternate attribute order
        const manifestRegex2 = /<item\s+[^>]*href="([^"]+)"[^>]*id="([^"]+)"[^>]*media-type="([^"]+)"[^>]*\/?>/gi;
        while ((match = manifestRegex2.exec(opfContent)) !== null) {
            if (!this.manifest[match[2]]) {
                this.manifest[match[2]] = {
                    href: match[1],
                    mediaType: match[3]
                };
            }
        }

        // Parse spine (reading order)
        const spineMatch = opfContent.match(/<spine[^>]*>([\s\S]*?)<\/spine>/i);
        if (spineMatch) {
            const itemrefRegex = /<itemref\s+idref="([^"]+)"[^>]*\/?>/gi;
            while ((match = itemrefRegex.exec(spineMatch[1])) !== null) {
                if (this.manifest[match[1]]) {
                    this.spine.push(this.manifest[match[1]].href);
                }
            }
        }

        // Load images as base64
        for (const [id, item] of Object.entries(this.manifest)) {
            if (item.mediaType.startsWith('image/')) {
                const imagePath = this.resolvePath(item.href);
                const imageFile = this.zip.file(imagePath);
                if (imageFile) {
                    const imageData = await imageFile.async('base64');
                    this.images.set(item.href, `data:${item.mediaType};base64,${imageData}`);
                }
            }
        }
    }

    resolvePath(href) {
        if (this.basePath) {
            return path.join(this.basePath, href).replace(/\\/g, '/');
        }
        return href;
    }

    async getChapterContent(href) {
        const filePath = this.resolvePath(href);
        const file = this.zip.file(filePath);
        if (!file) {
            console.warn(`File not found: ${filePath}`);
            return '';
        }
        let content = await file.async('string');

        // Replace image references with base64 data
        content = this.replaceImageReferences(content, href);

        return content;
    }

    replaceImageReferences(content, chapterHref) {
        const chapterDir = path.dirname(chapterHref);

        // Replace src attributes in img tags
        content = content.replace(/src="([^"]+)"/gi, (match, src) => {
            // Handle relative paths
            let resolvedSrc = src;
            if (!src.startsWith('data:') && !src.startsWith('http')) {
                if (src.startsWith('../')) {
                    resolvedSrc = path.join(chapterDir, src).replace(/\\/g, '/');
                } else if (!src.startsWith('/')) {
                    resolvedSrc = path.join(chapterDir, src).replace(/\\/g, '/');
                }
            }

            // Normalize the path
            resolvedSrc = resolvedSrc.replace(/^\.\//, '').replace(/\\/g, '/');

            // Check all possible paths
            for (const [imagePath, base64] of this.images) {
                const normalizedImagePath = imagePath.replace(/^\.\//, '').replace(/\\/g, '/');
                if (normalizedImagePath === resolvedSrc ||
                    normalizedImagePath.endsWith(src) ||
                    src.endsWith(normalizedImagePath) ||
                    path.basename(normalizedImagePath) === path.basename(src)) {
                    return `src="${base64}"`;
                }
            }
            return match;
        });

        // Also handle xlink:href for SVG images
        content = content.replace(/xlink:href="([^"]+)"/gi, (match, href) => {
            for (const [imagePath, base64] of this.images) {
                if (imagePath.endsWith(href) || href.endsWith(imagePath) ||
                    path.basename(imagePath) === path.basename(href)) {
                    return `xlink:href="${base64}"`;
                }
            }
            return match;
        });

        return content;
    }

    async getFullHtml() {
        let fullHtml = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>${this.escapeHtml(this.metadata.title)}</title>
    <style>
        @page {
            margin: 0;
        }

        body {
            font-family: Georgia, 'Times New Roman', serif;
            line-height: 1.6;
            color: #333;
            max-width: 100%;
            margin: 0;
            padding: 0;
        }

        .chapter {
            page-break-after: always;
            padding: 20px;
        }

        .chapter:last-child {
            page-break-after: avoid;
        }

        h1, h2, h3, h4, h5, h6 {
            color: #222;
            margin-top: 1.5em;
            margin-bottom: 0.5em;
            line-height: 1.3;
        }

        h1 { font-size: 2em; }
        h2 { font-size: 1.5em; }
        h3 { font-size: 1.25em; }

        p {
            margin: 0.8em 0;
            text-align: justify;
        }

        img {
            max-width: 100%;
            height: auto;
            display: block;
            margin: 1em auto;
        }

        figure {
            margin: 1em 0;
            text-align: center;
        }

        figcaption {
            font-size: 0.9em;
            color: #666;
            margin-top: 0.5em;
        }

        blockquote {
            margin: 1em 2em;
            padding-left: 1em;
            border-left: 3px solid #ccc;
            font-style: italic;
        }

        pre, code {
            font-family: 'Courier New', monospace;
            background: #f5f5f5;
            padding: 0.2em 0.4em;
            border-radius: 3px;
        }

        pre {
            padding: 1em;
            overflow-x: auto;
            white-space: pre-wrap;
            word-wrap: break-word;
        }

        table {
            border-collapse: collapse;
            width: 100%;
            margin: 1em 0;
        }

        th, td {
            border: 1px solid #ddd;
            padding: 8px;
            text-align: left;
        }

        th {
            background: #f5f5f5;
        }

        a {
            color: #0066cc;
            text-decoration: none;
        }

        ul, ol {
            margin: 1em 0;
            padding-left: 2em;
        }

        li {
            margin: 0.3em 0;
        }

        .title-page {
            text-align: center;
            padding-top: 30%;
        }

        .title-page h1 {
            font-size: 2.5em;
            margin-bottom: 0.5em;
        }

        .title-page .author {
            font-size: 1.5em;
            color: #666;
        }

        /* Preserve EPUB styles */
        .italic, em, i { font-style: italic; }
        .bold, strong, b { font-weight: bold; }
        .underline, u { text-decoration: underline; }
        .center { text-align: center; }
        .right { text-align: right; }

        /* Image handling */
        svg {
            max-width: 100%;
            height: auto;
        }

        /* Cover image */
        .cover-image {
            max-width: 100%;
            max-height: 100vh;
            object-fit: contain;
        }
    </style>
</head>
<body>
`;

        // Add title page
        fullHtml += `
<div class="chapter title-page">
    <h1>${this.escapeHtml(this.metadata.title)}</h1>
    <p class="author">${this.escapeHtml(this.metadata.author)}</p>
</div>
`;

        // Add chapters
        for (const chapterHref of this.spine) {
            let chapterContent = await this.getChapterContent(chapterHref);

            // Extract body content if full HTML document
            const bodyMatch = chapterContent.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
            if (bodyMatch) {
                chapterContent = bodyMatch[1];
            }

            // Extract embedded styles
            const styleMatches = chapterContent.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi);
            let embeddedStyles = '';
            for (const styleMatch of styleMatches) {
                embeddedStyles += styleMatch[1];
            }

            // Remove style and script tags from content
            chapterContent = chapterContent.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
            chapterContent = chapterContent.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');

            if (chapterContent.trim()) {
                fullHtml += `<div class="chapter">`;
                if (embeddedStyles) {
                    fullHtml += `<style>${embeddedStyles}</style>`;
                }
                fullHtml += `${chapterContent}</div>\n`;
            }
        }

        fullHtml += `
</body>
</html>`;

        return fullHtml;
    }

    escapeHtml(text) {
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }
}

// Conversion endpoint
app.post('/convert', upload.single('epub'), async (req, res) => {
    let browser = null;
    const tempFiles = [];

    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        tempFiles.push(req.file.path);

        const pageSize = req.body.pageSize || 'A4';
        const margin = parseInt(req.body.margin) || 20;

        console.log(`Converting: ${req.file.originalname}`);

        // Parse EPUB
        const parser = new EPUBParser(req.file.path);
        await parser.parse();

        console.log(`Title: ${parser.metadata.title}`);
        console.log(`Chapters: ${parser.spine.length}`);

        // Generate HTML
        const html = await parser.getFullHtml();

        // Save HTML temporarily for debugging (optional)
        const htmlPath = req.file.path + '.html';
        fs.writeFileSync(htmlPath, html);
        tempFiles.push(htmlPath);

        // Launch Puppeteer and generate PDF
        console.log('Launching browser...');
        browser = await puppeteer.launch({
            headless: 'new',
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        });

        const page = await browser.newPage();

        // Set content with wait for images
        await page.setContent(html, {
            waitUntil: ['load', 'networkidle0'],
            timeout: 60000
        });

        // Wait a bit for all images to render
        await page.evaluate(() => {
            return new Promise((resolve) => {
                const images = document.querySelectorAll('img');
                if (images.length === 0) {
                    resolve();
                    return;
                }

                let loaded = 0;
                const checkComplete = () => {
                    loaded++;
                    if (loaded >= images.length) {
                        resolve();
                    }
                };

                images.forEach(img => {
                    if (img.complete) {
                        checkComplete();
                    } else {
                        img.onload = checkComplete;
                        img.onerror = checkComplete;
                    }
                });

                // Timeout after 10 seconds
                setTimeout(resolve, 10000);
            });
        });

        console.log('Generating PDF...');
        const pdfBuffer = await page.pdf({
            format: pageSize,
            margin: {
                top: `${margin}mm`,
                right: `${margin}mm`,
                bottom: `${margin}mm`,
                left: `${margin}mm`
            },
            printBackground: true,
            preferCSSPageSize: false
        });

        await browser.close();
        browser = null;

        console.log('PDF generated successfully');

        // Clean up temp files
        tempFiles.forEach(file => {
            try {
                fs.unlinkSync(file);
            } catch (e) {
                console.warn(`Could not delete temp file: ${file}`);
            }
        });

        // Send PDF
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(req.file.originalname, '.epub')}.pdf"`);
        res.send(pdfBuffer);

    } catch (error) {
        console.error('Conversion error:', error);

        if (browser) {
            await browser.close();
        }

        // Clean up temp files
        tempFiles.forEach(file => {
            try {
                fs.unlinkSync(file);
            } catch (e) {}
        });

        res.status(500).json({ error: error.message || 'Conversion failed' });
    }
});

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
});

// Start server
app.listen(PORT, () => {
    console.log(`EPUB to PDF Converter running at http://localhost:${PORT}`);
});
