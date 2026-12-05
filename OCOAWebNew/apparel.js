const gallery = document.getElementById('apparelGallery');
const viewer = document.getElementById('apparelViewer');
const viewerImage = document.getElementById('apparelViewerImage');
const viewerTitle = document.getElementById('apparelViewerTitle');
const closeButton = document.getElementById('apparelViewerClose');
const prevButton = document.getElementById('apparelViewerPrev');
const nextButton = document.getElementById('apparelViewerNext');
const languageButton = document.getElementById('apparelLangToggle');
const photoCount = 50;
let currentPhoto = 1;

function photoDescription(number) {
    return document.body.classList.contains('lang-zh')
        ? `演出照片 ${number}`
        : `Performance photo ${number}`;
}

function photoUrl(number) {
    return `assets/apparel-${String(number).padStart(2, '0')}.jpg`;
}

function showPhoto(number) {
    currentPhoto = number;
    viewerImage.src = photoUrl(number);
    viewerImage.alt = photoDescription(number);
    viewerTitle.textContent = `${photoDescription(number)} (${number} / ${photoCount})`;
}

function movePhoto(offset) {
    showPhoto((currentPhoto - 1 + offset + photoCount) % photoCount + 1);
}

for (let number = 1; number <= photoCount; number++) {
    const button = document.createElement('button');
    const image = document.createElement('img');
    button.type = 'button';
    button.dataset.photo = number;
    image.src = photoUrl(number);
    image.alt = photoDescription(number);
    image.loading = 'lazy';
    button.appendChild(image);
    button.addEventListener('click', () => {
        showPhoto(number);
        viewer.showModal();
        closeButton.focus();
    });
    gallery.appendChild(button);
}

closeButton.addEventListener('click', () => viewer.close());
prevButton.addEventListener('click', () => movePhoto(-1));
nextButton.addEventListener('click', () => movePhoto(1));
viewer.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        event.preventDefault();
        viewer.close();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        movePhoto(event.key === 'ArrowLeft' ? -1 : 1);
    }
});

languageButton.addEventListener('click', () => {
    const isEn = document.body.classList.contains('lang-en');
    const lang = isEn ? 'zh' : 'en';
    document.body.classList.replace(isEn ? 'lang-en' : 'lang-zh', `lang-${lang}`);
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    localStorage.setItem('ocoa-lang', lang);
    gallery.querySelectorAll('button').forEach(button => {
        button.querySelector('img').alt = photoDescription(button.dataset.photo);
    });
});
