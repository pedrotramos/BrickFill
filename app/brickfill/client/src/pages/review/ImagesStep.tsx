import { useParams } from 'react-router';
import { ImageGallery } from '../../components/images/ImageGallery';

/** The Images step of the review workstation (ui-spec §4.6): the photo tour of the product in the address. */
export function ImagesStep() {
  const { ean = '' } = useParams();
  return ean ? <ImageGallery ean={ean} key={ean} /> : null;
}
