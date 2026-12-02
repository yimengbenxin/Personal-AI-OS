// Fixed Apple-event operations. Arguments are JSON data, never executable source.
function run(argv) {
    const input = JSON.parse(argv[0]);
    const app = Application('com.apple.iWork.Keynote');
    if (!app.running()) throw Error('KEYNOTE_NOT_RUNNING');
    function document(id, path) {
        const found = app.documents().filter(d => String(d.id()) === id && String(d.file()) === path);
        if (found.length !== 1) throw Error('PRESENTATION_TARGET_CHANGED');
        return found[0];
    }
    function tree(doc) {
        return doc.slides().map((slide, index) => ({
            slide_id: String(slide.id()), slide_number: index + 1,
            elements: slide.textItems().map(item => ({
                element_id: String(item.id()), kind: 'text', text: String(item.objectText()),
                bbox: [item.position()[0] / doc.width(), item.position()[1] / doc.height(),
                    (item.position()[0] + item.width()) / doc.width(), (item.position()[1] + item.height()) / doc.height()]
            }))
        }));
    }
    function verifyTree(actual, base) {
        if (actual.length !== base.length) throw Error('PRESENTATION_DECK_CHANGED');
        for (let i = 0; i < actual.length; i++) {
            const a = actual[i], b = base[i];
            const text = page => page.elements.map(e => [e.element_id, e.kind, e.text, e.bbox]);
            if (a.slide_id !== b.slide_id || a.slide_number !== b.slide_number ||
                JSON.stringify(text(a)) !== JSON.stringify(text(b))) throw Error('PRESENTATION_DECK_CHANGED');
        }
    }
    if (input.action === 'discover') {
        return JSON.stringify(app.documents().map(doc => ({
            document_id: String(doc.id()), path: String(doc.file()), display_name: String(doc.name())
        })));
    }
    if (input.action === 'read') {
        const doc = document(input.document_id, input.path);
        if (doc.modified()) throw Error('PRESENTATION_UNSAVED_CHANGES');
        return JSON.stringify({slides: tree(doc), current_slide: String(doc.currentSlide().id()), playing: app.playing()});
    }
    if (!['apply', 'readback'].includes(input.action)) throw Error('PRESENTATION_ACTION_INVALID');
    // NSWorkspace has already opened the review copy with activates=false.
    if (input.copy_path === input.path) throw Error('PRESENTATION_REVIEW_COPY_IS_SOURCE');
    const copies = app.documents().filter(d => String(d.file()) === input.copy_path);
    if (copies.length !== 1) throw Error('PRESENTATION_REVIEW_COPY_UNAVAILABLE');
    const copy = copies[0], snapshot = input.slide_id !== undefined;
    try {
        if (copy.modified()) throw Error('PRESENTATION_REVIEW_COPY_MODIFIED');
        const slides = copy.slides();
        if (input.action === 'apply' || snapshot) {
            const original = document(input.document_id, input.path);
            if (original.modified()) throw Error('PRESENTATION_UNSAVED_CHANGES');
            verifyTree(tree(copy), input.base_slides);
            if (snapshot) {
                verifyTree(tree(original), input.base_slides);
                const selected = slides[input.slide_number - 1];
                if (!Number.isInteger(input.slide_number) || !selected || String(selected.id()) !== input.slide_id ||
                    String(original.currentSlide().id()) !== input.slide_id) throw Error('PRESENTATION_SLIDE_CHANGED');
            }
        }
        const expected = input.action === 'apply' ? 'before_text' : 'after_text';
        const checked = input.edits.map(edit => {
            const slide = slides[edit.slide_number - 1];
            if (!slide || String(slide.id()) !== edit.slide_id) throw Error('PRESENTATION_SLIDE_CHANGED');
            const items = slide.textItems().filter(item => String(item.id()) === edit.element_id);
            if (items.length !== 1 || String(items[0].objectText()) !== edit[expected]) throw Error('PRESENTATION_TEXT_CHANGED');
            return {item: items[0], text: edit.after_text};
        });
        if (input.action === 'apply') {
            for (const edit of checked) edit.item.objectText = edit.text;
            app.save(copy);
        } else if (snapshot) {
            for (let i = 0; i < slides.length; i++) slides[i].skipped = i !== input.slide_number - 1;
            app.export(copy, {as: 'slide images', to: Path(input.export_path),
                withProperties: {imageFormat: 'JPEG', skippedSlides: false, allStages: false}});
        }
    } finally {
        app.close(copy, {saving: 'no'});
    }
    return JSON.stringify({verified: true});
}
