# EPUB to PDF Converter

A web application that converts EPUB ebooks to PDF while preserving formatting and images.

## Features

- **Drag & drop upload** - Simple file upload interface
- **Preserves formatting** - Headings, paragraphs, lists, tables, blockquotes, code blocks
- **Embeds images** - All EPUB images are converted to base64 and included in the PDF
- **Customizable output** - Choose page size (A4, Letter, A5, Legal) and margins
- **Chapter support** - Maintains chapter structure with page breaks

## Installation

```bash
npm install
```

## Usage

```bash
npm start
```

Open http://localhost:3000 in your browser.

## How It Works

1. EPUB file is uploaded and parsed using JSZip (EPUB files are ZIP archives)
2. Extracts metadata, spine (reading order), and manifest from the OPF file
3. Converts all images to base64 data URIs for embedding
4. Builds a complete HTML document with all chapters and styles
5. Uses Puppeteer (headless Chrome) to render HTML and generate PDF

## Dependencies

- **express** - Web server
- **multer** - File upload handling
- **jszip** - EPUB parsing
- **puppeteer** - PDF generation with full CSS support

## License

ISC
